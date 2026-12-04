/**
 * Where the setup guide lives.
 *
 * The user is sent here when the relay is not set up, or when the relay is
 * too old for this version of Wingman. A link to nowhere is worse than no
 * link: the user is told to do something and has nothing to read.
 *
 * The guide is **in this repository** until the relay's own repository is
 * published: the relay serves the phone's page, so it has to be readable
 * before it can be trusted, and until then there is no public page to point
 * at. A test (`guide-link.test.ts`) keeps the link and the guide in step —
 * a heading that is renamed fails the test rather than the user's browser.
 *
 * This module holds nothing but the address, so that the check does not
 * need the extension-host runtime.
 */

/** The address of the setup guide in this project's published page. */
export const REMOTE_SELF_HOSTING_URL = 'https://github.com/sqowe/wingman#remote-control';
