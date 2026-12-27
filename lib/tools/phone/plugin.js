// Installed by `macbuild tools add`. With PHONE_TOOLS=1 the app lets a Mac read its Documents folder over USB,
// which is how `phone app` talks to it. Without it this changes nothing.
const { withInfoPlist } = require('expo/config-plugins');

module.exports = (config) => {
  if (process.env.PHONE_TOOLS !== '1') return config;
  return withInfoPlist(config, (c) => {
    c.modResults.UIFileSharingEnabled = true;
    return c;
  });
};
