/**
 * Prodigy Brain — fork-level brand switches.
 *
 * Prodigy Brain is a fork of SoloMD (MIT, © xiangdong li). The upstream app
 * talks to services run by its author: anonymous telemetry, an update feed
 * and installer downloads, a theme marketplace, a sponsors list, public share
 * pages and a "star us on GitHub" prompt. None of those belong to this
 * product, so they are switched off here in one place.
 *
 * To turn a surface back on, point it at Prodigy Brain's own endpoint first,
 * then gate it on its own flag rather than flipping this one.
 */
export const BRAND_NAME = 'Prodigy Brain';

/** When false, no code path contacts the upstream author's hosted services. */
export const UPSTREAM_SERVICES_ENABLED = false;
