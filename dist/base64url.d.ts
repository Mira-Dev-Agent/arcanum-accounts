/** Strict base64url encoding and decoding, using only `btoa`/`atob` so it runs in browsers, workers and Node. */
export declare function base64UrlEncode(bytes: Uint8Array): string;
/** Decodes strict base64url (no padding, no other characters); null when the text isn't valid. */
export declare function base64UrlDecode(text: string): Uint8Array<ArrayBuffer> | null;
