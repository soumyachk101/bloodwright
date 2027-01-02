import { withBloodwright } from './launch.js';
import { loadPeer } from './playwright-peer.js';

export { CDPClient, connectDirect, launchDirect } from './direct.js';

const playwright = loadPeer('playwright');
export const { _android, _electron, devices, errors, firefox, request, selectors, webkit } = playwright;
export const chromium = withBloodwright(playwright.chromium, { replacesPlaywright: true });
