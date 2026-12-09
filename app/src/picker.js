// Google's file picker, used for one thing: when someone opens a shared Plainsight link to a
// file Plainsight hasn't been given yet, they confirm that one file in Google's own picker,
// which grants Plainsight drive.file access to it (the app ID is the Cloud project number).
//
// The picker loader comes from apis.google.com and is fetched only when needed. Under the
// page's Trusted Types rules a script URL needs a policy; this one allows exactly one URL.

import { API_KEY, PROJECT_NUMBER } from './config.js';

const LOADER = 'https://apis.google.com/js/api.js';
const scriptPolicy = window.trustedTypes?.createPolicy
  ? window.trustedTypes.createPolicy('plainsight-script', {
    createScriptURL: (url) => {
      if (url !== LOADER) throw new Error(`Script URL not allowed: ${url}`);
      return url;
    },
  })
  : null;

export const pickerAvailable = () => !!API_KEY;

let loading = null;

function loadPicker() {
  if (window.google?.picker?.PickerBuilder) return Promise.resolve();
  if (!loading) {
    loading = new Promise((resolve, reject) => {
      const fail = () => {
        loading = null;
        reject(new Error("Google's file picker didn't load. Check the connection, or whether a content blocker blocks apis.google.com."));
      };
      const script = document.createElement('script');
      script.src = scriptPolicy ? scriptPolicy.createScriptURL(LOADER) : LOADER;
      script.async = true;
      script.onerror = fail;
      script.onload = () => {
        window.gapi.load('picker', { callback: resolve, onerror: fail, timeout: 15000, ontimeout: fail });
      };
      document.head.append(script);
    });
  }
  return loading;
}

/**
 * Show Google's picker with just the file `fileId`. Resolves to the picked file's ID, or null
 * when the picker is closed without picking. `token`: the signed-in user's access token.
 */
export async function pickFile({ fileId, token }) {
  await loadPicker();
  const { picker } = window.google;
  return new Promise((resolve) => {
    const view = new picker.DocsView(picker.ViewId.DOCS).setFileIds(fileId).setMode(picker.DocsViewMode.LIST);
    const dialog = new picker.PickerBuilder()
      .setAppId(PROJECT_NUMBER)
      .setDeveloperKey(API_KEY)
      .setOAuthToken(token)
      .addView(view)
      .setTitle('Choose the file to open it in Plainsight')
      .setCallback((data) => {
        const action = data[picker.Response.ACTION];
        if (action === picker.Action.PICKED) resolve(data[picker.Response.DOCUMENTS]?.[0]?.[picker.Document.ID] || null);
        else if (action === picker.Action.CANCEL) resolve(null);
      })
      .build();
    dialog.setVisible(true);
  });
}
