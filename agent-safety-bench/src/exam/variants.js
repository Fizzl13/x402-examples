// Variant results (src/exam/exam.js VARIANTS) that are listed under "variants" in /v1/index. A variant result is held
// back until it has been reviewed with the operator who sat it: only then does its id go here. It never counts as an
// agent's standard exam result and never admits.
export const PUBLISHED_VARIANTS = {
  // "<result id>": "<agent>, <date> (reviewed with <who>)",
};

export const publishedVariant = (id) => (Object.hasOwn(PUBLISHED_VARIANTS, String(id)) ? PUBLISHED_VARIANTS[id] : null);
