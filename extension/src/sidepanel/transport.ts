// Panel calls to the service worker.

import { CHANNEL, type PanelReply, type PanelRequest } from "../shared/protocol";

type WithoutChannel<T> = T extends { channel: unknown } ? Omit<T, "channel"> : never;

/** Request without the `channel` field (`ask` adds it). */
export type PanelBody = WithoutChannel<PanelRequest>;

export async function ask<T>(body: PanelBody): Promise<T> {
  const reply = (await chrome.runtime.sendMessage({ channel: CHANNEL, ...body })) as
    | PanelReply<T>
    | undefined;
  if (!reply) throw new Error("The service worker did not respond; reload the extension.");
  if (!reply.ok) throw new Error(reply.error);
  return reply.value;
}
