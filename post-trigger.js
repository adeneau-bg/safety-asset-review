// Run this once to post the "Request Safety Review" button to your chosen channel.
// Usage: node post-trigger.js CHANNEL_ID
// Example: node post-trigger.js C0123456789

require('dotenv').config();
const { WebClient } = require('@slack/web-api');

const client = new WebClient(process.env.SLACK_BOT_TOKEN);
const channelId = process.argv[2];

if (!channelId) {
  console.error('Usage: node post-trigger.js CHANNEL_ID');
  process.exit(1);
}

(async () => {
  await client.chat.postMessage({
    channel: channelId,
    text: 'Submit a safety asset review request',
    blocks: [
      {
        type: 'section',
        text: {
          type: 'mrkdwn',
          text: '*Safety Asset Review*\nNeed approval on photos or video? Submit a request below.',
        },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            action_id: 'open_safety_modal',
            text: { type: 'plain_text', text: '📋 Request Safety Review', emoji: true },
            style: 'primary',
          },
        ],
      },
    ],
  });
  console.log(`✅ Trigger button posted to channel ${channelId}`);
})();
