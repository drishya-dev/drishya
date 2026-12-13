declare const DRISHYA_PACKAGE_VERSION: string | undefined;
/** The packaged build defines the version; a source checkout is a draft. */
export const VERSION = typeof DRISHYA_PACKAGE_VERSION === 'string' ? DRISHYA_PACKAGE_VERSION : '0.1.0-draft';
