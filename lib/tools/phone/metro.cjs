// Installed by `macbuild tools add`. With PHONE_TOOLS=1 the build carries tools/phone: release code, with React's
// profiling renderer. Without it nothing of the tools reaches the bundle.
const path = require('path');

function apply(config) {
  const on = process.env.PHONE_TOOLS === '1';
  if (on) {
    const polyfills = config.serializer.getPolyfills;
    config.serializer.getPolyfills = (context) => [...(polyfills ? polyfills(context) : []), path.join(__dirname, 'polyfill.js')];
    // Component names have to survive minification.
    config.transformer.minifierConfig = { ...config.transformer.minifierConfig, keep_fnames: true, mangle: { keep_fnames: true } };
    // Its own cache, so code built one way is never served to the other.
    config.cacheVersion = `${config.cacheVersion ?? ''}-phone`;
  }
  const resolve = config.resolver.resolveRequest;
  config.resolver.resolveRequest = (context, name, platform) => {
    if (!on && name.endsWith('tools/phone/entry')) return { type: 'empty' };
    const wanted = on ? name.replace(/ReactFabric-prod$/, 'ReactFabric-profiling') : name;
    return (resolve ?? context.resolveRequest)(context, wanted, platform);
  };
  return config;
}

// A config may be an object, a promise of one, or a function that returns one.
module.exports = function withPhoneTools(config) {
  if (typeof config === 'function') return async (...args) => apply(await config(...args));
  return typeof config?.then === 'function' ? config.then(apply) : apply(config);
};
