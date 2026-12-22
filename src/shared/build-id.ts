declare const __BUILD_ID__: string;
declare const __VERSION__: string;

/** Set by esbuild `define`; background and content come from one build, so a mismatch means the page holds an older content script. */
export const BUILD_ID: string = typeof __BUILD_ID__ === "string" ? __BUILD_ID__ : "dev";
/** package.json version, set by esbuild `define`. */
export const VERSION: string = typeof __VERSION__ === "string" ? __VERSION__ : "dev";
