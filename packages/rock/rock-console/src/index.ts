/**
 * @ytpo-ai/rock-console — Rock workbench console shell. The package's substance
 * is the browser half (`./client`): it selects the default landing panel for
 * the Rock web surface, which has no chat surface to open on. This host half
 * carries no runtime API.
 * @module @ytpo-ai/rock-console
 */

/** Provides no host-side behavior; the browser half owns all Rock console UI. */
export function apply(): void {}
