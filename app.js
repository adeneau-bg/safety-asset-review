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

// ─── HANDLE CONTACT BUTTONS (no-op) ─────────────────────────────────────────
app.action(/^contact_\d+$/, async ({ ack }) => {
  await ack();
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

  const projectName   = values.project_block.project_input.value;
  const deadline      = values.deadline_block.deadline_input.selected_date;
  const safetyGroups  = values.safety_contact_block?.safety_contact_input?.selected_options || [];
  const isDrone       = values.drone_block.drone_input.selected_options?.length > 0;
  const useCase       = values.use_case_block?.use_case_input?.value || null;
  const assetLink     = values.link_block.link_input.value;
  const uploadedFiles = values.file_block?.file_input?.files || [];

  // ── Shared message helpers ──────────────────────────────────────────────

  const headerAndDetailBlocks = () => {
    const formatDate = (dateStr) => {
      if (!dateStr) return '_None_';
      const [year, month, day] = dateStr.split('-').map(Number);
      const date = new Date(year, month - 1, day);
      const monthName = date.toLocaleString('default', { month: 'long' });
      const suffix = day === 1 || day === 21 || day === 31 ? 'st'
        : day === 2 || day === 22 ? 'nd'
        : day === 3 || day === 23 ? 'rd' : 'th';
      return `${monthName} ${day}${suffix}, ${year}`;
    };

    return [
      { type: 'divider' },
      {
        type: 'header',
        text: { type: 'plain_text', text: '📋 Safety Review Request', emoji: true },
      },
      {
        type: 'section',
        block_id: 'project_info',
        text: { type: 'mrkdwn', text: `*Project:* ${projectName}` },
      },
      {
        type: 'section',
        fields: [
          { type: 'mrkdwn', text: `*Submitted by:*\n<@${submitter}>` },
          { type: 'mrkdwn', text: `*Response Deadline:*\n${formatDate(deadline)}` },
        ],
      },
      ...(useCase ? [{
        type: 'section',
        text: { type: 'mrkdwn', text: `*Use Case:* ${useCase}` },
      }] : []),
      {
        type: 'section',
        text: { type: 'mrkdwn', text: `*Safety Contacts:*` },
      },
      {
        type: 'actions',
        elements: safetyGroups.map(o => {
          const contact = config.safetyContacts[parseInt(o.value)];
          const url = contact.type === 'user'
            ? `slack://user?team=T03LRM6Q2&id=${contact.tag}`
            : `slack://app?team=T03LRM6Q2&id=${contact.tag}`;
          return {
            type: 'button',
            text: { type: 'plain_text', text: contact.label, emoji: true },
            url,
            action_id: `contact_${parseInt(o.value)}`,
          };
        }),
      },
      ...(isDrone ? [{
        type: 'section',
        text: { type: 'mrkdwn', text: `*Drone* 🚁` },
      }] : []),
    ];
  };

  const fileLinks = () => {
    if (uploadedFiles.length === 0) return null;
    let photoCount = 0;
    let videoCount = 0;
    return uploadedFiles.map(f => {
      const isVideo = f.mimetype?.startsWith('video/');
      if (isVideo) { videoCount++; return `<${f.permalink}|Video ${videoCount}>`; }
      else { photoCount++; return `<${f.permalink}|Photo ${photoCount}>`; }
    }).join('  ');
  };

  const hasMedia = uploadedFiles.length > 0 || !!assetLink;
  const channelId = process.env.SAFETY_REVIEW_CHANNEL;

  // ── Collect user IDs to DM ──────────────────────────────────────────────

  const selectedContacts = safetyGroups.map(o => config.safetyContacts[parseInt(o.value)]);
  const userIdsToDM = new Set();

  for (const contact of selectedContacts) {
    if (contact.type === 'user') {
      userIdsToDM.add(contact.tag);
    } else if (contact.type === 'usergroup') {
      try {
        const result = await client.usergroups.users.list({ usergroup: contact.tag });
        for (const userId of result.users) userIdsToDM.add(userId);
      } catch (err) {
        console.error(`Failed to get members of group ${contact.tag}:`, err);
      }
    }
  }

  if (isDrone) {
    if (config.droneApprovalType === 'user') {
      userIdsToDM.add(config.droneApprovalTag);
    } else if (config.droneApprovalType === 'usergroup') {
      try {
        const result = await client.usergroups.users.list({ usergroup: config.droneApprovalTag });
        for (const userId of result.users) userIdsToDM.add(userId);
      } catch (err) {
        console.error(`Failed to get drone approval group members:`, err);
      }
    }
  }

  // ── Post to channel ─────────────────────────────────────────────────────

  if (hasMedia) {
    const channelBlocks = [...headerAndDetailBlocks()];
    if (assetLink) {
      channelBlocks.push({ type: 'section', text: { type: 'mrkdwn', text: assetLink } });
    }
    await client.chat.postMessage({
      channel: channelId,
      text: '📋 Safety Review Request',
      blocks: channelBlocks,
      unfurl_links: true,
      unfurl_media: true,
    });
    if (uploadedFiles.length > 0) {
      await client.chat.postMessage({
        channel: channelId,
        text: fileLinks(),
        unfurl_links: true,
        unfurl_media: true,
      });
    }
  }

  const channelButtonsMsg = await client.chat.postMessage({
    channel: channelId,
    text: hasMedia ? 'Awaiting approval...' : '📋 Safety Review Request',
    blocks: hasMedia
      ? buildButtonBlocks(isDrone)
      : [...headerAndDetailBlocks(), ...buildButtonBlocks(isDrone)],
    metadata: {
      event_type: 'safety_review',
      event_payload: { submitter_id: submitter, channel_id: channelId, channel_ts: '', dms: [] },
    },
  });

  const channelTs = channelButtonsMsg.ts;

  // ── Send DMs and collect timestamps ────────────────────────────────────

  const dmRecords = [];

  for (const userId of userIdsToDM) {
    try {
      // Get the DM channel ID (D...) for this user
      const dmChannelResult = await client.conversations.open({ users: userId });
      const dmChannelId = dmChannelResult.channel.id;

      let dmButtonsMsg;

      if (hasMedia) {
        const dmBlocks = [...headerAndDetailBlocks()];
        if (assetLink) {
          dmBlocks.push({ type: 'section', text: { type: 'mrkdwn', text: assetLink } });
        }
        await client.chat.postMessage({
          channel: dmChannelId,
          text: '📋 Safety Review Request',
          blocks: dmBlocks,
          unfurl_links: true,
          unfurl_media: true,
        });
        if (uploadedFiles.length > 0) {
          await client.chat.postMessage({
            channel: dmChannelId,
            text: fileLinks(),
            unfurl_links: true,
            unfurl_media: true,
          });
        }
        dmButtonsMsg = await client.chat.postMessage({
          channel: dmChannelId,
          text: 'Awaiting your approval...',
          blocks: buildButtonBlocks(isDrone),
          metadata: {
            event_type: 'safety_review_dm',
            event_payload: {
              submitter_id: submitter,
              channel_id: channelId,
              channel_ts: channelTs,
              dms: [],
            },
          },
        });
      } else {
        dmButtonsMsg = await client.chat.postMessage({
          channel: dmChannelId,
          text: 'Awaiting your approval...',
          blocks: [...headerAndDetailBlocks(), ...buildButtonBlocks(isDrone)],
          metadata: {
            event_type: 'safety_review_dm',
            event_payload: {
              submitter_id: submitter,
              channel_id: channelId,
              channel_ts: channelTs,
              dms: [],
            },
          },
        });
      }

      dmRecords.push({ dmChannelId, ts: dmButtonsMsg.ts });

    } catch (err) {
      console.error(`Failed to DM user ${userId}:`, err);
    }
  }

  // ── Update all messages with full dm records ────────────────────────────

  // Update channel message metadata with all DM timestamps
  await client.chat.update({
    channel: channelId,
    ts: channelTs,
    blocks: hasMedia
      ? buildButtonBlocks(isDrone)
      : [...headerAndDetailBlocks(), ...buildButtonBlocks(isDrone)],
    text: hasMedia ? 'Awaiting approval...' : '📋 Safety Review Request',
    metadata: {
      event_type: 'safety_review',
      event_payload: { submitter_id: submitter, channel_id: channelId, channel_ts: channelTs, dms: dmRecords },
    },
  });

  // Update each DM message metadata with all DM timestamps
  for (const { dmChannelId, ts } of dmRecords) {
    try {
      await client.chat.update({
        channel: dmChannelId,
        ts,
        blocks: hasMedia
          ? buildButtonBlocks(isDrone)
          : [...headerAndDetailBlocks(), ...buildButtonBlocks(isDrone)],
        text: 'Awaiting your approval...',
        metadata: {
          event_type: 'safety_review_dm',
          event_payload: {
            submitter_id: submitter,
            channel_id: channelId,
            channel_ts: channelTs,
            dms: dmRecords,
          },
        },
      });
    } catch (err) {
      console.error(`Failed to update DM metadata for ${dmChannelId}:`, err);
    }
  }

  await client.chat.postMessage({
    channel: submitter,
    text: `✅ Your safety review request has been submitted! You'll be notified here when it's reviewed.`,
  });
});

// ─── SHARED APPROVAL HANDLER ──────────────────────────────────────────────────
async function handleApproval({ ack, body, action, client, blockId, statusKey }) {
  await ack();

  const reviewer       = body.user.id;
  const originalBlocks = body.message.blocks;
  const metadata       = body.message.metadata?.event_payload;
  const submitterId    = metadata?.submitter_id;
  const channelId      = metadata?.channel_id;
  const channelTs      = metadata?.channel_ts;
  const dms            = metadata?.dms || [];

  let statusText, dmText;
  if (action.action_id === 'approved') {
    statusText = `✅ *APPROVED* by <@${reviewer}>`;
    dmText     = `✅ Your safety asset submission was *approved* by <@${reviewer}>.`;
  } else if (action.action_id === 'not_approved') {
    statusText = `❌ *NOT APPROVED* by <@${reviewer}>`;
    dmText     = `❌ Your safety asset submission was *not approved* by <@${reviewer}>. Please review.`;
  } else if (action.action_id === 'drone_approved') {
    statusText = `🚁 *DRONE APPROVED* by <@${reviewer}>`;
    dmText     = `🚁 Your safety asset submission received *drone approval* from <@${reviewer}>.`;
  } else {
    statusText = `❌ *DRONE NOT APPROVED* by <@${reviewer}>`;
    dmText     = `❌ Your safety asset submission was *rejected for drone content* by <@${reviewer}>. Please review.`;
  }

  const updateMessage = async (channel, ts, existingBlocks, existingMetadata) => {
    const updated = existingBlocks.filter(b => b.block_id !== blockId);
    updated.push({
      type: 'section',
      block_id: statusKey,
      text: { type: 'mrkdwn', text: statusText },
    });
    await client.chat.update({
      channel,
      ts,
      blocks: updated,
      text: statusText,
      metadata: existingMetadata,
    });
  };

  // Update the message that was clicked
  await updateMessage(body.channel.id, body.message.ts, originalBlocks, body.message.metadata);

  // Update channel message if clicked from DM
  if (channelId && channelTs && body.channel.id !== channelId) {
    try {
      const channelMsg = await client.conversations.history({
        channel: channelId,
        latest: channelTs,
        limit: 1,
        inclusive: true,
      });
      if (channelMsg.messages?.[0]) {
        await updateMessage(channelId, channelTs, channelMsg.messages[0].blocks || [], channelMsg.messages[0].metadata);
      }
    } catch (err) {
      console.error('Failed to update channel message:', err);
    }
  }

  // Update all other DM messages using dmChannelId
  for (const { dmChannelId, ts } of dms) {
    if (body.channel.id === dmChannelId && body.message.ts === ts) continue;
    try {
      const dmMsg = await client.conversations.history({
        channel: dmChannelId,
        latest: ts,
        limit: 1,
        inclusive: true,
      });
      if (dmMsg.messages?.[0]) {
        await updateMessage(dmChannelId, ts, dmMsg.messages[0].blocks || [], dmMsg.messages[0].metadata);
      }
    } catch (err) {
      console.error(`Failed to update DM for ${dmChannelId}:`, err);
    }
  }

  if (submitterId) {
    await client.chat.postMessage({ channel: submitterId, text: dmText });
  }
}

// ─── HANDLE PHOTO/VIDEO APPROVAL BUTTONS ─────────────────────────────────────
app.action(/^(approved|not_approved)$/, async (args) => {
  await handleApproval({ ...args, blockId: 'action_buttons', statusKey: 'approval_status' });
});

// ─── HANDLE DRONE APPROVAL BUTTONS ───────────────────────────────────────────
app.action(/^(drone_approved|drone_not_approved)$/, async (args) => {
  await handleApproval({ ...args, blockId: 'drone_action_buttons', statusKey: 'drone_approval_status' });
});

// ─── TAG FORMATTER ────────────────────────────────────────────────────────────
function formatTag(tag, type) {
  if (type === 'user') return `<@${tag}>`;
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
        block_id: 'use_case_block',
        label: { type: 'plain_text', text: '5. Use Case' },
        optional: true,
        element: {
          type: 'plain_text_input',
          action_id: 'use_case_input',
          placeholder: { type: 'plain_text', text: 'Describe how these assets will be used...' },
          multiline: true,
        },
      },
      {
        type: 'input',
        block_id: 'link_block',
        label: { type: 'plain_text', text: '6. Link to Photos / Video' },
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
        label: { type: 'plain_text', text: '7. Upload Photos / Video' },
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
          text: { type: 'plain_text', text: '✅ Approve', emoji: true },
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
          text: { type: 'plain_text', text: '❌ Reject', emoji: true },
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
          text: { type: 'plain_text', text: '🚁 Drone Approve', emoji: true },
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
          text: { type: 'plain_text', text: '❌ Drone Reject', emoji: true },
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