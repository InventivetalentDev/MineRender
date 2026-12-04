import { registerBrowserEnv } from "minerender";

declare const MINERENDER_SECTION_WORKER: string;

// esbuild does not emit the worker file that the library loads by default, so build.mjs bundles it separately.
// Import this module on pages that build worlds with section meshing.
registerBrowserEnv({ sectionWorker: MINERENDER_SECTION_WORKER });
