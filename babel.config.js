module.exports = {
  presets: ['babel-preset-expo'],
  env: {
    production: {
      // Not drop_console in metro.config.js: the Android release build turns the minifier off
      // when Hermes compiles the bundle, and that option belongs to the minifier.
      plugins: [['transform-remove-console', { exclude: ['error', 'warn'] }]],
    },
  },
};
