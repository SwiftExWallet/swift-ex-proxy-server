// Public marker that a trade was made through SwiftEx, so analytics
// (e.g. DefiLlama) can attribute it without trusting our own API.
// Never change this value: every past tagged trade is identified by it.
export const SWIFTEX_TAG = 'swiftex';
