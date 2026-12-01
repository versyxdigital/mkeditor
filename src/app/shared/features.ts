import defaults from '../config/features.json';

declare const __MKEDITOR_FEATURE_FLAGS__: typeof defaults;

/** Both runtimes receive the same build flags; main reads its generated JSON. */
export const featureFlags: Readonly<typeof defaults> = Object.freeze(
  typeof __MKEDITOR_FEATURE_FLAGS__ === 'undefined'
    ? defaults
    : __MKEDITOR_FEATURE_FLAGS__,
);
