/** Only the active Launchpad frame can route reads to its Git tool. The
 * conversation still owns its selection, working directory and Git tickets. */
export class ConversationGitTool {
  private enabled = false;
  private readId?: string;
  private actionId?: string;

  constructor(private readonly host: (message: object) => void, private readonly post: (request: object) => void,
    private readonly current: () => { id: string; workdir?: string } | undefined, private readonly refresh: () => void) {}

  reset() { this.enabled = false; this.readId = this.actionId = undefined; }

  openTurn(messageId: string, index: number): boolean {
    const target = this.current();
    if (!this.enabled || !target) return false;
    this.host({ type: 'workflow-git-open', version: 1, id: target.id, messageId, index });
    return true;
  }

  handle(request: Record<string, unknown>): boolean {
    if (request.action === 'git-tool-ready') {
      this.enabled = !!request.id && request.id === this.current()?.id;
      return true;
    }
    if (!this.enabled || !['git-read', 'git-run', 'git-refresh'].includes(String(request.action))) return false;
    const target = this.current();
    if (!target || request.id !== target.id) return true;
    if (request.action === 'git-refresh') { this.refresh(); return true; }
    const { requestId, messageId, ticket, operation } = request;
    if (typeof requestId !== 'string') return true;
    if (request.action === 'git-run') {
      this.actionId = requestId;
      this.host({ type: 'workflow-git-action', version: 1, ticket, requestId, action: operation });
    } else {
      this.readId = requestId;
      this.post(typeof messageId === 'string' ? { type: 'bot-git-review', requestId, messageId }
        : { type: 'bot-git-workspace', requestId, workdir: target.workdir, lazy: true,
          ...(typeof request.fileId === 'string' && { fileId: request.fileId }) });
    }
    return true;
  }

  receive(message: Record<string, unknown>): boolean {
    const { requestId, type } = message;
    const target = this.current();
    if (!target || !requestId || requestId !== this.readId) return false;
    if (type !== 'bot-git-review-result' && type !== 'bot-git-workspace-result' &&
        !(type === 'error' && ['bot-git-review', 'bot-git-workspace'].includes(String(message.requestType)))) return false;
    this.readId = undefined;
    const { workspace, review, file, message: error, requestType } = message;
    this.host({ type: 'workflow-git-reply', version: 1, id: target.id, requestId, result: { type, requestType, workspace, review, file, message: error } });
    return true;
  }

  actionResult(result: { requestId: string; status: string }): boolean {
    const target = this.current();
    if (!target || !this.actionId || result.requestId !== this.actionId) return false;
    this.actionId = undefined;
    this.refresh();
    this.host({ type: 'workflow-git-reply', version: 1, id: target.id, requestId: result.requestId,
      result: { type: 'git-result', status: result.status } });
    return true;
  }
}
