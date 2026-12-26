import assert from 'node:assert/strict';

// Wait for the destination to report a visible, selected record before testing
// the explicit independent-tab action. No popup is required to follow a link.
export async function openPresentedEntry(page, card) {
  const count = page.context().pages().length;
  await card.locator('.resource-target').click();
  const pane = page.locator('.entry-pane');
  await pane.locator('iframe[data-ready=true]').waitFor();
  assert.equal(page.context().pages().length, count);
  const [tab] = await Promise.all([page.context().waitForEvent('page'), pane.locator('[data-action=open-tab]').click()]);
  await pane.locator('[data-action=close-entry]').click();
  return tab;
}
