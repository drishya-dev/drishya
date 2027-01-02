import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { expect, test } from './legacy-test.ts';
import { App } from '../../apps/daemon/src/app.ts';
import { startServer, type RunningServer } from './browser-server.ts';
import { PASTE_TOKEN, pasteText, tokenAcross } from './paste-text.ts';

let dir: string, app: App, server: RunningServer;
test.beforeAll(async () => { dir = mkdtempSync(join(tmpdir(), 'drishya-questions-')); app = new App(dir); server = await startServer({ app, port: 0, token: 'synthetic-questions' }); });
test.afterAll(async () => { await server.close(); await app.close(); if (!resolve(dir).startsWith(resolve(tmpdir()) + sep)) throw new Error('unsafe temporary path'); rmSync(dir, { recursive: true, force: true }); });

const expandFirstEdit = async (page: import('@playwright/test').Page) => {
  const op = page.locator('article.op-edit').first();
  // Keyboard, not a pointer: moving the pointer over the card can start hover reading, which moves it under the click.
  const expand = op.locator('button.op-expand'); await expand.focus(); await page.keyboard.press('Enter'); await expect(expand).toHaveAttribute('aria-expanded', 'true');
  return page.getByRole('region', { name: 'Operation detail' });
};

test('a note survives reload, returns to its step and resolves only explicitly', async ({ page }) => {
  await page.goto(new URL('/?demo&experience=modern', server.launchUrl).href);
  const step = await expandFirstEdit(page);
  const targetTitle = await page.locator('article.op.expanded .op-title').first().innerText();
  await step.getByText('Add a note', { exact: true }).click();
  await step.getByRole('textbox', { name: 'Note on this step', exact: true }).fill('Check the zero-total path before approving');
  await step.getByRole('button', { name: 'Needs follow-up' }).focus(); await page.keyboard.press('Enter');
  await step.getByRole('textbox', { name: 'Note owner' }).fill('Reviewer');
  await step.getByRole('button', { name: 'Save note', exact: true }).focus(); await page.keyboard.press('Enter');
  await expect(step).toContainText('Saved locally');
  await page.reload();
  const menu=page.locator('details.workspace-menu').first();
  if(!(await menu.evaluate(el=>(el as HTMLDetailsElement).open)))await menu.locator(':scope>summary').click();
  await menu.getByRole('button', { name: 'Notes · 1', exact: true }).click();
  const notes = page.getByRole('dialog', { name: 'Notes', exact: true });
  await expect(notes.getByRole('region', { name: 'Needs follow-up' })).toContainText('Check the zero-total path');
  await notes.getByRole('button', { name: 'Preview notes to follow up' }).click();
  await expect(notes.getByRole('textbox', { name: 'Notes handoff preview' })).toHaveValue(/Step reference:/);
  await notes.locator('.question-target').click();
  await expect(page.locator('article.op.expanded .op-title').first()).toHaveText(targetTitle);
  await page.keyboard.press('Escape');
  if(!(await menu.evaluate(el=>(el as HTMLDetailsElement).open)))await menu.locator(':scope>summary').click();
  await menu.getByRole('button', { name: 'Notes · 1', exact: true }).click();
  await notes.getByRole('button', { name: 'Resolve', exact: true }).click();
  await expect(notes.getByRole('region', { name: 'Needs follow-up' })).toHaveCount(0);
  await notes.getByText('Resolved · 1', { exact: true }).click();
  await expect(notes).toContainText('Check the zero-total path');
  await notes.getByRole('button', { name: 'Reopen', exact: true }).click();
  await expect(notes.getByRole('region', { name: 'Needs follow-up' })).toContainText('Check the zero-total path');
  await page.setViewportSize({ width: 600, height: 844 });
  await expect(notes).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

const savedNotes = (page: import('@playwright/test').Page) => page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('drishya-step-notes-v1:')).map(key => localStorage.getItem(key)).join('\n'));

test('a long paste into a note keeps no half of a secret that crosses the limit', async ({ page }) => {
  await page.goto(new URL('/?demo&experience=modern', server.launchUrl).href);
  const step = await expandFirstEdit(page);
  await step.getByText('Add a note', { exact: true }).click();
  const note = step.getByRole('textbox', { name: 'Note on this step', exact: true }), owner = step.getByRole('textbox', { name: 'Note owner' });
  await note.focus(); await pasteText(page, tokenAcross(3000));
  await expect(note).toHaveValue(/^word word /);
  await step.getByRole('button', { name: 'Needs follow-up' }).focus(); await page.keyboard.press('Enter');
  await owner.focus(); await pasteText(page, tokenAcross(80));
  await expect(owner).toHaveValue(/^word word /);
  await step.getByRole('button', { name: 'Save note', exact: true }).focus(); await page.keyboard.press('Enter');
  await expect(step).toContainText('Saved locally');
  const saved = await savedNotes(page);
  expect(saved).toContain('word word');
  expect(saved).not.toContain(PASTE_TOKEN.slice(0, 8));
  expect(await note.inputValue()).not.toContain(PASTE_TOKEN.slice(0, 8));
  expect(await owner.inputValue()).not.toContain(PASTE_TOKEN.slice(0, 8));
});

test('a long paste keeps the limit, the text around it, the cursor and undo', async ({ page }) => {
  await page.goto(new URL('/?demo&experience=modern', server.launchUrl).href);
  const step = await expandFirstEdit(page);
  await step.getByText('Add a note', { exact: true }).click();
  const note = step.getByRole('textbox', { name: 'Note on this step', exact: true });
  const caret = () => note.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd]);
  await note.focus(); await page.keyboard.type('before after');
  for (let i = 0; i < 'after'.length; i++) await page.keyboard.press('ArrowLeft');
  // Text with no secret is cut exactly where the browser cuts it.
  await pasteText(page, 'x'.repeat(4000));
  await expect(note).toHaveValue(`before ${'x'.repeat(3000 - 12)}after`);
  expect(await caret()).toEqual([2995, 2995]);
  await page.keyboard.press('ControlOrMeta+z');
  await expect(note).toHaveValue('before after');
  // The limit, less the text after the cursor, now falls inside the token.
  await pasteText(page, tokenAcross(3000 - 12));
  const value = await note.inputValue(), at = (await caret())[0]!;
  expect(value).toMatch(/^before word word .*after$/); expect(value.length).toBeLessThanOrEqual(3000);
  expect(value).not.toContain(PASTE_TOKEN.slice(0, 8)); expect(value.slice(at)).toBe('after');
  await page.keyboard.type('!');
  await expect(note).toHaveValue(/!after$/);
  await page.keyboard.press('ControlOrMeta+z'); await page.keyboard.press('ControlOrMeta+z');
  await expect(note).toHaveValue('before after');
  // A paste that fits is left to the browser, token and all: saving hides it.
  await pasteText(page, PASTE_TOKEN);
  await expect(note).toHaveValue(`before ${PASTE_TOKEN}after`);
});

test('a long paste of very many short lines is saved without the secret at its end', async ({ page }) => {
  await page.goto(new URL('/?demo&experience=modern', server.launchUrl).href);
  const step = await expandFirstEdit(page);
  await step.getByText('Add a note', { exact: true }).click();
  const note = step.getByRole('textbox', { name: 'Note on this step', exact: true });
  await note.focus(); await pasteText(page, `${'a\n'.repeat(1490)}${PASTE_TOKEN} and then more words follow.`);
  await expect(note).toHaveValue(/^(a\n){1490}/);
  await step.getByRole('button', { name: 'Save note', exact: true }).focus(); await page.keyboard.press('Enter');
  await expect(step).toContainText('Saved locally');
  const saved = await savedNotes(page);
  expect(saved).toContain('a\\na\\na'); expect(saved).not.toContain(PASTE_TOKEN.slice(0, 8));
});
