import type { Page } from '@playwright/test';

/** A made-up token, and text whose character `limit` falls 20 characters into it: too short there for any rule to know. */
export const PASTE_TOKEN = 'ghp_Zq7Rk2Lm9Xw4Tn6Vb1Yc8Hd3Jf5Gp0Sa7Ue2';
export const tokenAcross = (limit: number) => `${'word '.repeat(limit).slice(0, limit - 21)} ${PASTE_TOKEN} and then more words follow.`;

/** A real paste into the focused field, through the clipboard and the keyboard. */
export async function pasteText(page: Page, text: string) {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate(value => navigator.clipboard.writeText(value), text);
  await page.keyboard.press('ControlOrMeta+v');
}
