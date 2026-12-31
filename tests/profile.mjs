import { siteUrl } from '../packages/contracts/platform.mjs';
const home = siteUrl('homepage');
const course = siteUrl('course');
const piano = siteUrl('piano');
export async function openProfile(browser, errors) {
  const context = await browser.newContext({ reducedMotion: 'reduce' });
  context.setDefaultTimeout(6000);
  const page = await context.newPage();
  page.on('pageerror', (err) => errors.push(err.message));
  page.on('request', (req) => {
    if (![home, course, piano].includes(new URL(req.url()).origin + '/'))
      errors.push('unexpected origin');
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  return page;
}
