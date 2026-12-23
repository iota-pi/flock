/**
 * The build this page is running: a hash of its contents, or undefined on the dev server and in tests.
 * The build puts it in the page's HTML (src/site/appVersionPlugin.ts) rather than in the JS, where it
 * would change the name of every file that imports it. The service worker keeps the HTML with the JS it
 * loads, so this stays right offline, and after a newer build is deployed.
 */
export function getAppRelease(): string | undefined {
  return document.querySelector<HTMLMetaElement>('meta[name="app-version"]')?.content || undefined
}

export function getAppVersion(): string {
  return getAppRelease() ?? 'development'
}
