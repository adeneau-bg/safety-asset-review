require('dotenv').config();
const config = require('./config.json');
const { App } = require('@slack/bolt');
const axios = require('axios');

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_TOKEN,
  signingSecret: process.env.SLACK_SIGNING_SECRET,
  socketMode: true,
});

// ─── OPEN MODAL WHEN BUTTON IS CLICKED ──────────────────────────────────────
app.action('open_safety_modal', async ({ body, ack, client }) => {
  await ack();
  await client.views.open({
    trigger_id: body.trigger_id,
    view: buildModal(),
  });
});

// ─── SLASH COMMAND ───────────────────────────────────────────────────────────
app.command('/safety-approve', async ({ ack, body, client }) => {
  await ack();
  await client.views.open({
    trigger_id: body.trigger_id,
    view: buildModal(),
  });
});

// ─── HANDLE MODAL SUBMISSION ─────────────────────────────────────────────────
app.view('safety_review_submit', async ({ ack, body, view, client }) => {
  await ack();

  const values = view.state.values;
  const submitter = body.user.id;

  const projectName  = values.project_block.project_input.value;
  const deadline     = values.deadline_block.deadline_input.selected_date;
  const safetyGroups = values.safety_contact_block?.safety_contact_input?.selected_options || [];
  const isDrone      = values.drone_block.drone_input.selected_options?.length > 0;
  const assetLink    = values.link_block.link_input.value;
  const uploadedFiles = values.file_block?.file_input?.files || [];

  // Build plain text labels for display
  const safetyLabels = safetyGroups.map(o => {
    const contact = config.safetyContacts[parseInt(o.value)];
    return contact.label;
  }).join(', ');

  // 1. Post header separator to channel
  await client.chat.postMessage({
    channel: process.env.SAFETY_REVIEW_CHANNEL,
    text: '📋 New Safety Asset Review Request',
    blocks: [
      {
        type: 'header',
        text: { type: 'plain_text', text: '━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━', emoji: true },
      },
      {
        type: 'header',
        text: { type: 'plain_text', text: '📋 Safety Asset Review Request', emoji: true },
      },
    ],
  });

  // 2. Post project details to channel
  await client.chat.postMessage({
    channel: process.env.SAFETY_REVIEW_CHANNEL,
    text: `Safety review request from <@${submitter}>`,
    blocks: [
      {
        type: 'section',
        block_id: 'project_info',
        text: { type: 'mrkdwn', text: `*Project:* ${projectName}` },
      },
      {
        type: 'section',
        fields: [
          { type: 'mrkdwn', text: `*Submitted by:*\n<@${submitter}>` },
          { type: 'mrkdwn', text: `*Response Deadline:*\n${deadline}` },
        ],
      },
      {
        type: 'section',
        text: { type: 'mrkdwn', text: `*Safety Contacts:*\n${safetyLabels || '_None selected_'}` },
      },
    ],
  });

  // 3. Post uploaded files to channel
  if (uploadedFiles.length > 0) {
    const linkedFiles = uploadedFiles.map((f, i) => `<${f.permalink}|Photo ${i + 1}>`).join('  ');
    try {
      await client.chat.postMessage({
        channel: process.env.SAFETY_REVIEW_CHANNEL,
        text: linkedFiles,
      });
    } catch (err) {
      console.error('File share error:', err);
    }
  }

  // 4. Post drone content line to channel if applicable
  if (isDrone) {
    await client.chat.postMessage({
      channel: process.env.SAFETY_REVIEW_CHANNEL,
      text: `🚁 Drone content — requires drone approval`,
      blocks: [
        {
          type: 'section',
          text: { type: 'mrkdwn', text: `🚁 *Drone content* — requires drone approval ${formatTag(config.droneApprovalTag, config.droneApprovalType)}` },
        },
      ],
    });
  }

  // 5. Post asset link to channel if provided
  if (assetLink) {
    try {
      await client.chat.postMessage({
        channel: process.env.SAFETY_REVIEW_CHANNEL,
        text: assetLink,
      });
    } catch (err) {
      console.error('Asset link error:', err);
    }
  }

  // 6. Post approval buttons to channel — store submitter ID in metadata
  const channelButtonBlocks = buildButtonBlocks(isDrone);
  const channelButtonsMsg = await client.chat.postMessage({
    channel: process.env.SAFETY_REVIEW_CHANNEL,
    text: 'Awaiting approval...',
    blocks: channelButtonBlocks,
    metadata: {
      event_type: 'safety_review',
      event_payload: { submitter_id: submitter },
    },
  });

  const channelTs = channelButtonsMsg.ts;
  const channelId = process.env.SAFETY_REVIEW_CHANNEL;

  // 7. Collect all user IDs to DM
  const selectedContacts = safetyGroups.map(o => config.safetyContacts[parseInt(o.value)]);
  const userIdsToDM = new Set();

  for (const contact of selectedContacts) {
    if (contact.type === 'user') {
      userIdsToDM.add(contact.tag);
    } else if (contact.type === 'usergroup') {
      try {
        const result = await client.usergroups.users.list({ usergroup: contact.tag });
        for (const userId of result.users) {
          userIdsToDM.add(userId);
        }
      } catch (err) {
        console.error(`Failed to get members of group ${contact.tag}:`, err);
      }
    }
  }

  // Also DM drone approval contact if drone content
  if (isDrone) {
    if (config.droneApprovalType === 'user') {
      userIdsToDM.add(config.droneApprovalTag);
    } else if (config.droneApprovalType === 'usergroup') {
      try {
        const result = await client.usergroups.users.list({ usergroup: config.droneApprovalTag });
        for (const userId of result.users) {
          userIdsToDM.add(userId);
        }
      } catch (err) {
        console.error(`Failed to get drone approval group members:`, err);
      }
    }
  }

  // 8. Send each user a DM with full submission + their own approval buttons
  for (const userId of userIdsToDM) {
    try {
      // Post DM header
      await client.chat.postMessage({
        channel: userId,
        text: '📋 New Safety Asset Review Request',
        blocks: [
          {
            type: 'header',
            text: { type: 'plain_text', text: '📋 Safety Asset Review Request', emoji: true },
          },
          {
            type: 'section',
            text: { type: 'mrkdwn', text: `*Project:* ${projectName}` },
          },
          {
            type: 'section',
            fields: [
              { type: 'mrkdwn', text: `*Submitted by:*\n<@${submitter}>` },
              { type: 'mrkdwn', text: `*Response Deadline:*\n${deadline}` },
            ],
          },
          {
            type: 'section',
            text: { type: 'mrkdwn', text: `*Safety Contacts:*\n${safetyLabels || '_None selected_'}` },
          },
        ],
      });

      // Post drone line if applicable
      if (isDrone) {
        await client.chat.postMessage({
          channel: userId,
          text: '🚁 Drone content',
          blocks: [
            {
              type: 'section',
              text: { type: 'mrkdwn', text: `🚁 *Drone content* — requires drone approval` },
            },
          ],
        });
      }

      // Open DM channel once for all file uploads
      const dmChannel = await client.conversations.open({ users: userId });
      const dmChannelId = dmChannel.channel.id;

      // Post asset link if provided
      if (assetLink) {
        await client.chat.postMessage({
          channel: userId,
          text: assetLink,
        });
      }

      // Post file links in DM — reviewers can click to view
      if (uploadedFiles.length > 0) {
        const linkedFiles = uploadedFiles.map((f, i) => `<${f.permalink}|Photo ${i + 1}>`).join('  ');
        await client.chat.postMessage({
          channel: userId,
          text: linkedFiles,
        });
      }

      const dmButtonBlocks = buildButtonBlocks(isDrone);
      await client.chat.postMessage({
        channel: userId,
        text: 'Awaiting your approval...',
        blocks: dmButtonBlocks,
        metadata: {
          event_type: 'safety_review_dm',
          event_payload: {
            submitter_id: submitter,
            channel_id: channelId,
            channel_ts: channelTs,
          },
        },
      });

    } catch (err) {
      console.error(`Failed to DM user ${userId}:`, err);
    }
  }

  // DM the submitter a confirmation
  await client.chat.postMessage({
    channel: submitter,
    text: `✅ Your safety review request has been submitted! You'll be notified here when it's reviewed.`,
  });
});

// ─── HANDLE PHOTO/VIDEO APPROVAL BUTTONS ─────────────────────────────────────
app.action(/^(approved|not_approved)$/, async ({ ack, body, action, client }) => {
  await ack();

  const reviewer       = body.user.id;
  const originalBlocks = body.message.blocks;
  const metadata       = body.message.metadata?.event_payload;
  const submitterId    = metadata?.submitter_id;
  const channelId      = metadata?.channel_id;
  const channelTs      = metadata?.channel_ts;

  let statusText, dmText;
  if (action.action_id === 'approved') {
    statusText = `🚧 *APPROVED* by <@${reviewer}>`;
    dmText     = `🚧 Your safety asset submission was *approved* by <@${reviewer}>.`;
  } else {
    statusText = `🚫 *NOT APPROVED* by <@${reviewer}>`;
    dmText     = `🚫 Your safety asset submission was *not approved* by <@${reviewer}>. Please review and resubmit.`;
  }

  // Update the DM message
  const updatedDmBlocks = originalBlocks.filter(b => b.block_id !== 'action_buttons');
  updatedDmBlocks.push({
    type: 'section',
    block_id: 'approval_status',
    text: { type: 'mrkdwn', text: statusText },
  });

  await client.chat.update({
    channel: body.channel.id,
    ts: body.message.ts,
    blocks: updatedDmBlocks,
    text: statusText,
    metadata: body.message.metadata,
  });

  // Also update the channel message if we have the reference
  if (channelId && channelTs) {
    try {
      const channelMsg = await client.conversations.history({
        channel: channelId,
        latest: channelTs,
        limit: 1,
        inclusive: true,
      });
      if (channelMsg.messages?.[0]) {
        const channelBlocks = channelMsg.messages[0].blocks || [];
        const updatedChannelBlocks = channelBlocks.filter(b => b.block_id !== 'action_buttons');
        updatedChannelBlocks.push({
          type: 'section',
          block_id: 'approval_status',
          text: { type: 'mrkdwn', text: statusText },
        });
        await client.chat.update({
          channel: channelId,
          ts: channelTs,
          blocks: updatedChannelBlocks,
          text: statusText,
          metadata: channelMsg.messages[0].metadata,
        });
      }
    } catch (err) {
      console.error('Failed to update channel message:', err);
    }
  }

  // Notify the submitter
  if (submitterId) {
    await client.chat.postMessage({
      channel: submitterId,
      text: dmText,
    });
  }
});

// ─── HANDLE DRONE APPROVAL BUTTONS ───────────────────────────────────────────
app.action(/^(drone_approved|drone_not_approved)$/, async ({ ack, body, action, client }) => {
  await ack();

  const reviewer       = body.user.id;
  const originalBlocks = body.message.blocks;
  const metadata       = body.message.metadata?.event_payload;
  const submitterId    = metadata?.submitter_id;
  const channelId      = metadata?.channel_id;
  const channelTs      = metadata?.channel_ts;

  let statusText, dmText;
  if (action.action_id === 'drone_approved') {
    statusText = `🎯 *DRONE APPROVED* by <@${reviewer}>`;
    dmText     = `🎯 Your safety asset submission received *drone approval* from <@${reviewer}>.`;
  } else {
    statusText = `🎯🚫 *DRONE NOT APPROVED* by <@${reviewer}>`;
    dmText     = `🎯🚫 Your safety asset submission was *not approved for drone content* by <@${reviewer}>. Please review and resubmit.`;
  }

  // Update the DM message
  const updatedDmBlocks = originalBlocks.filter(b => b.block_id !== 'drone_action_buttons');
  updatedDmBlocks.push({
    type: 'section',
    block_id: 'drone_approval_status',
    text: { type: 'mrkdwn', text: statusText },
  });

  await client.chat.update({
    channel: body.channel.id,
    ts: body.message.ts,
    blocks: updatedDmBlocks,
    text: statusText,
    metadata: body.message.metadata,
  });

  // Also update the channel message if we have the reference
  if (channelId && channelTs) {
    try {
      const channelMsg = await client.conversations.history({
        channel: channelId,
        latest: channelTs,
        limit: 1,
        inclusive: true,
      });
      if (channelMsg.messages?.[0]) {
        const channelBlocks = channelMsg.messages[0].blocks || [];
        const updatedChannelBlocks = channelBlocks.filter(b => b.block_id !== 'drone_action_buttons');
        updatedChannelBlocks.push({
          type: 'section',
          block_id: 'drone_approval_status',
          text: { type: 'mrkdwn', text: statusText },
        });
        await client.chat.update({
          channel: channelId,
          ts: channelTs,
          blocks: updatedChannelBlocks,
          text: statusText,
          metadata: channelMsg.messages[0].metadata,
        });
      }
    } catch (err) {
      console.error('Failed to update channel message:', err);
    }
  }

  // Notify the submitter
  if (submitterId) {
    await client.chat.postMessage({
      channel: submitterId,
      text: dmText,
    });
  }
});

// ─── TAG FORMATTER ────────────────────────────────────────────────────────────
function formatTag(tag, type) {
  if (type === 'user') {
    return `<@${tag}>`;
  }
  return `<!subteam^${tag}>`;
}

// ─── MODAL BUILDER ────────────────────────────────────────────────────────────
function buildModal() {
  return {
    type: 'modal',
    callback_id: 'safety_review_submit',
    title: { type: 'plain_text', text: 'Safety Asset Review' },
    submit: { type: 'plain_text', text: 'Submit' },
    close: { type: 'plain_text', text: 'Cancel' },
    blocks: [
      {
        type: 'input',
        block_id: 'project_block',
        label: { type: 'plain_text', text: '1. Project' },
        hint: { type: 'plain_text', text: 'Salesforce lookup coming soon — enter project name for now' },
        element: {
          type: 'plain_text_input',
          action_id: 'project_input',
          placeholder: { type: 'plain_text', text: 'e.g. Atlanta Medical Center #12345 — Atlanta, GA' },
        },
      },
      {
        type: 'input',
        block_id: 'deadline_block',
        label: { type: 'plain_text', text: '2. Response Deadline' },
        element: {
          type: 'datepicker',
          action_id: 'deadline_input',
          placeholder: { type: 'plain_text', text: 'Select a date' },
        },
      },
      {
        type: 'input',
        block_id: 'safety_contact_block',
        label: { type: 'plain_text', text: '3. Safety Contact(s)' },
        hint: { type: 'plain_text', text: 'Select all that apply' },
        optional: true,
        element: {
          type: 'multi_static_select',
          action_id: 'safety_contact_input',
          placeholder: { type: 'plain_text', text: 'Select safety contacts...' },
          options: config.safetyContacts.map((c, i) => ({
            text: { type: 'plain_text', text: c.label },
            value: String(i),
          })),
        },
      },
      {
        type: 'input',
        block_id: 'drone_block',
        label: { type: 'plain_text', text: '4. Drone Content?' },
        optional: true,
        element: {
          type: 'checkboxes',
          action_id: 'drone_input',
          options: [
            { text: { type: 'mrkdwn', text: '🚁  Yes, this was captured with a drone' }, value: 'drone' },
          ],
        },
      },
      {
        type: 'input',
        block_id: 'link_block',
        label: { type: 'plain_text', text: '5. Link to Photos / Video' },
        optional: true,
        element: {
          type: 'plain_text_input',
          action_id: 'link_input',
          placeholder: { type: 'plain_text', text: 'https://...' },
        },
      },
      {
        type: 'input',
        block_id: 'file_block',
        label: { type: 'plain_text', text: '6. Upload Photos / Video' },
        optional: true,
        element: {
          type: 'file_input',
          action_id: 'file_input',
          filetypes: ['jpg', 'jpeg', 'png', 'gif', 'mp4', 'mov', 'pdf'],
          max_files: 10,
        },
      },
    ],
  };
}

// ─── BUTTON BLOCKS BUILDER ────────────────────────────────────────────────────
function buildButtonBlocks(isDrone) {
  const blocks = [
    { type: 'divider' },
    {
      type: 'actions',
      block_id: 'action_buttons',
      elements: [
        {
          type: 'button',
          action_id: 'approved',
          text: { type: 'plain_text', text: '🚧 Approved', emoji: true },
          style: 'primary',
          confirm: {
            title: { type: 'plain_text', text: 'Confirm Approval' },
            text: { type: 'mrkdwn', text: 'Mark these assets as *approved*?' },
            confirm: { type: 'plain_text', text: 'Yes, approve' },
            deny: { type: 'plain_text', text: 'Cancel' },
          },
        },
        {
          type: 'button',
          action_id: 'not_approved',
          text: { type: 'plain_text', text: '🚫 Not Approved', emoji: true },
          style: 'danger',
          confirm: {
            title: { type: 'plain_text', text: 'Confirm Rejection' },
            text: { type: 'mrkdwn', text: 'Mark these assets as *not approved*?' },
            confirm: { type: 'plain_text', text: 'Yes, reject' },
            deny: { type: 'plain_text', text: 'Cancel' },
          },
        },
      ],
    },
  ];

  if (isDrone) {
    blocks.push({
      type: 'actions',
      block_id: 'drone_action_buttons',
      elements: [
        {
          type: 'button',
          action_id: 'drone_approved',
          text: { type: 'plain_text', text: '🎯 Drone Approved', emoji: true },
          confirm: {
            title: { type: 'plain_text', text: 'Confirm Drone Approval' },
            text: { type: 'mrkdwn', text: 'Mark drone content as *approved*?' },
            confirm: { type: 'plain_text', text: 'Yes, approve' },
            deny: { type: 'plain_text', text: 'Cancel' },
          },
        },
        {
          type: 'button',
          action_id: 'drone_not_approved',
          text: { type: 'plain_text', text: '🎯🚫 Drone Not Approved', emoji: true },
          style: 'danger',
          confirm: {
            title: { type: 'plain_text', text: 'Confirm Drone Rejection' },
            text: { type: 'mrkdwn', text: 'Mark drone content as *not approved*?' },
            confirm: { type: 'plain_text', text: 'Yes, reject' },
            deny: { type: 'plain_text', text: 'Cancel' },
          },
        },
      ],
    });
  }

  return blocks;
}

// ─── START ────────────────────────────────────────────────────────────────────
(async () => {
  await app.start();
  console.log('⚡ Safety Asset Review bot is running');
})();