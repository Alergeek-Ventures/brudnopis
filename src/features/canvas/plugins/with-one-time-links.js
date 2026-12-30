const { withMainActivity } = require('expo/config-plugins');

/**
 * Android starts the activity again with its first intent when the user comes back to the app after
 * the system has ended it. After a start from the "New note" button that would open a new note
 * instead of the list. A link that is new then comes through onNewIntent.
 */
module.exports = (config) =>
  withMainActivity(config, (config) => {
    const { contents } = config.modResults;
    if (contents.includes('savedInstanceState != null')) return config;
    if (!contents.includes('super.onCreate(null)')) {
      throw new Error('with-one-time-links: MainActivity has no super.onCreate(null)');
    }
    config.modResults.contents = contents.replace(
      'super.onCreate(null)',
      `if (savedInstanceState != null) {
      intent = android.content.Intent(android.content.Intent.ACTION_MAIN)
    }
    super.onCreate(null)`,
    );
    return config;
  });
