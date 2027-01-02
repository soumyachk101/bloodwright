const platforms = [
  ['Android', /Android (\d+(?:\.\d+){0,2})/, 'arm'],
  ['iOS', /(?:iPhone OS|iPad; CPU OS) (\d+(?:_\d+)?)/, 'arm'],
  ['macOS', /Mac OS X (\d+(?:_\d+){0,2})/],
  ['Windows', /Windows\D+(\d+(?:\.\d+){0,2})/, 'x86'],
  ['Linux', /linux()/i, 'x86'],
];

/** The client hints Playwright derives from a custom user agent. */
export function userAgentMetadata(userAgent, mobile = false) {
  if (!userAgent) return;
  const [platform, pattern, architecture] = platforms.find(([, pattern]) => pattern.test(userAgent)) ?? ['Windows', /$()/, 'x86'];
  return {
    mobile: Boolean(mobile), model: '', platform, platformVersion: pattern.exec(userAgent)[1],
    architecture: userAgent.includes('ARM') ? 'arm' : architecture ?? (userAgent.includes('Intel') ? 'x86' : 'arm'),
  };
}
