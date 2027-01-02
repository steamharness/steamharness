use crate::handle::FileHandle;
use std::cell::OnceCell;
use std::time::{Duration, Instant};
use std::{error::Error, io, path::Path, thread};
use windows_sys::Win32::Foundation::{ERROR_LOCK_VIOLATION, ERROR_SHARING_VIOLATION};

// Detached project hosts can keep Electron's icudtl.dat open for two minutes.
// Share one grace period across the scan, then let the existing 16 attempts
// (~62 s) and Retry/Cancel dialog handle persistent failures as before.
const GRACE: Duration = Duration::from_secs(90);
const POLL: Duration = Duration::from_millis(500);

#[derive(Default)]
pub(super) struct LockWait {
    deadline: OnceCell<Instant>,
}

impl LockWait {
    pub(super) fn open(
        &self,
        log: &slog::Logger,
        path: &Path,
    ) -> Result<FileHandle, Box<dyn Error>> {
        loop {
            let error = match FileHandle::new(path) {
                Ok(handle) => return Ok(handle),
                Err(error) => error,
            };
            let code = error
                .downcast_ref::<io::Error>()
                .and_then(io::Error::raw_os_error);
            if !matches!(
                code.map(|c| c as u32),
                Some(ERROR_SHARING_VIOLATION | ERROR_LOCK_VIOLATION)
            ) {
                return Err(error);
            }
            let deadline = self.deadline.get_or_init(|| {
                info!(
                    log,
                    "Waiting for locked Studio files before replacement: {:?}", path
                );
                Instant::now() + GRACE
            });
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(error);
            }
            thread::sleep(POLL.min(remaining));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs::{self, OpenOptions};
    use std::os::windows::fs::OpenOptionsExt;

    #[test]
    fn acquires_the_exclusive_handle_after_a_reader_exits() {
        let log = slog::Logger::root(slog::Discard, o!());
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("icudtl.dat");
        fs::write(&path, b"old").unwrap();
        let reader = OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&path)
            .unwrap();
        let release = thread::spawn(move || {
            thread::sleep(Duration::from_millis(100));
            drop(reader);
        });
        let wait = LockWait::default();
        let handle = wait.open(&log, &path).unwrap();
        release.join().unwrap();
        assert!(fs::File::open(&path).is_err());
        handle.close().unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"old");
    }

    #[test]
    fn only_file_locks_get_grace_and_expiry_preserves_the_original_error() {
        let log = slog::Logger::root(slog::Discard, o!());
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("icudtl.dat");
        let wait = LockWait::default();
        let err = wait.open(&log, &path).err().unwrap();
        assert_eq!(
            err.downcast_ref::<io::Error>().unwrap().kind(),
            io::ErrorKind::NotFound
        );
        assert!(wait.deadline.get().is_none());

        let _holder = fs::File::create(&path).unwrap();
        let deadline = Instant::now() + Duration::from_millis(50);
        wait.deadline.set(deadline).unwrap();
        let err = wait.open(&log, &path).err().unwrap();
        assert!(Instant::now() >= deadline);
        assert_eq!(
            err.downcast_ref::<io::Error>().unwrap().raw_os_error(),
            Some(32)
        );
        assert_eq!(wait.deadline.get(), Some(&deadline));
    }
}
