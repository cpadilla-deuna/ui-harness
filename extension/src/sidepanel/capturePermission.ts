// Screenshots need `<all_urls>` (or activeTab, lost on navigation or tab switch).

const ALL_URLS = "<all_urls>";

/** The error `captureTab` throws when Chrome refuses the capture. */
export const isCaptureDenied = (message: string): boolean =>
  message.includes("Could not capture the tab");

export const hasCapturePermission = (): Promise<boolean> =>
  chrome.permissions.contains({ origins: [ALL_URLS] });

/** Must run from a user gesture (a click). Resolves to whether it is now granted. */
export const requestCapturePermission = (): Promise<boolean> =>
  chrome.permissions.request({ origins: [ALL_URLS] });

export const revokeCapturePermission = async (): Promise<boolean> =>
  !(await chrome.permissions.remove({ origins: [ALL_URLS] }));
