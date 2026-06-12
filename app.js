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

// ─── OPEN APPROVAL COMMENT MODAL ─────────────────────────────────────────────
app.action(/^(approved|not_approved|drone_approved|drone_not_approved)$/, async ({ ack, body, action, client }) => {
  await ack();

  const actionId    = action.action_id;
  const channelId   = body.channel.id;
  const messageTs   = body.message.ts;
// Always fetch fresh metadata from channel buttons message
  let metadata = body.message.metadata?.event_payload;
  
  // If metadata is missing (e.g. after first approval stripped it), 
  // look it up from the safety review channel
  if (!metadata) {
    try {
      const freshMsg = await client.conversations.history({
        channel: body.channel.id,
        latest: body.message.ts,
        limit: 1,
        inclusive: true,
      });
      metadata = freshMsg.messages?.[0]?.metadata?.event_payload;
    } catch (err) {
      console.error('Failed to fetch fresh metadata:', err);
    }
  }

  const titles = {
    approved:          { title: '✅ Approve',        label: 'Approving these assets. Add an optional comment:' },
    not_approved:      { title: '❌ Reject',          label: 'Rejecting these assets. Add an optional comment:' },
    drone_approved:    { title: '🚁 Drone Approve',  label: 'Approving drone content. Add an optional comment:' },
    drone_not_approved:{ title: '❌ Drone Reject',   label: 'Rejecting drone content. Add an optional comment:' },
  };

  const { title, label } = titles[actionId];
  console.log('Opening approval modal for action:', actionId);
  console.log('Metadata from message:', JSON.stringify(metadata, null, 2));

  await client.views.open({
    trigger_id: body.trigger_id,
    view: {
      type: 'modal',
      callback_id: 'approval_comment_submit',
      private_metadata: JSON.stringify({
        action_id: actionId,
        channel_id: channelId,
        message_ts: messageTs,
        original_metadata: metadata,
      }),
      title: { type: 'plain_text', text: title },
      submit: { type: 'plain_text', text: 'Confirm' },
      close: { type: 'plain_text', text: 'Cancel' },
      blocks: [
        {
          type: 'input',
          block_id: 'comment_block',
          optional: actionId === 'approved' || actionId === 'drone_approved',
          label: { type: 'plain_text', text: label },
          element: {
            type: 'plain_text_input',
            action_id: 'comment_input',
            multiline: true,
            placeholder: { type: 'plain_text', text: actionId === 'approved' || actionId === 'drone_approved' ? 'Optional comment...' : 'Required — please explain why these assets were not approved.' },
          },
        },
      ],
    },
  });
});

// ─── HANDLE APPROVAL COMMENT MODAL SUBMISSION ────────────────────────────────
app.view('approval_comment_submit', async ({ ack, body, view, client }) => {
  await ack();

  const reviewer  = body.user.id;
  const comment   = view.state.values.comment_block?.comment_input?.value || null;
  const private_metadata = JSON.parse(view.private_metadata);
  const { action_id, channel_id, message_ts, original_metadata } = private_metadata;

  const submitterId   = original_metadata?.submitter_id;
  const projectName   = original_metadata?.project_name || 'your project';
  const metaChannelId = original_metadata?.channel_id;
  const metaChannelTs = original_metadata?.channel_ts;
  const dms           = original_metadata?.dms || [];

  let statusText, dmText, blockId, statusKey;

  if (action_id === 'approved') {
    blockId    = 'action_buttons';
    statusKey  = 'approval_status';
    statusText = `✅ *APPROVED* by <@${reviewer}>${comment ? `\n💬 _${comment}_` : ''}`;
    dmText     = `✅ Your submission for *${projectName}* was *approved* by <@${reviewer}>.${comment ? `\n💬 _${comment}_` : ''}`;
  } else if (action_id === 'not_approved') {
    blockId    = 'action_buttons';
    statusKey  = 'approval_status';
    statusText = `❌ *NOT APPROVED* by <@${reviewer}>${comment ? `\n💬 _${comment}_` : ''}`;
    dmText     = `❌ Your submission for *${projectName}* was *not approved* by <@${reviewer}>. Please review.${comment ? `\n💬 _${comment}_` : ''}`;
  } else if (action_id === 'drone_approved') {
    blockId    = 'drone_action_buttons';
    statusKey  = 'drone_approval_status';
    statusText = `🚁 *DRONE APPROVED* by <@${reviewer}>${comment ? `\n💬 _${comment}_` : ''}`;
    dmText     = `🚁 Your submission for *${projectName}* received *drone approval* from <@${reviewer}>.${comment ? `\n💬 _${comment}_` : ''}`;
  } else {
    blockId    = 'drone_action_buttons';
    statusKey  = 'drone_approval_status';
    statusText = `❌ *DRONE NOT APPROVED* by <@${reviewer}>${comment ? `\n💬 _${comment}_` : ''}`;
    dmText     = `❌ Your submission for *${projectName}* was *rejected for drone content* by <@${reviewer}>. Please review.${comment ? `\n💬 _${comment}_` : ''}`;
  }

  // Always fetch the channel buttons message to get the authoritative metadata + DM list
  let authoritativeDms = dms;
  let authoritativeMetadata = original_metadata;

  if (metaChannelId && metaChannelTs) {
    try {
      const channelMsg = await client.conversations.history({
        channel: metaChannelId,
        latest: metaChannelTs,
        limit: 1,
        inclusive: true,
      });
      console.log('Raw channel message metadata:', JSON.stringify(channelMsg.messages?.[0]?.metadata, null, 2));
      if (channelMsg.messages?.[0]?.metadata?.event_payload) {
        authoritativeMetadata = channelMsg.messages[0].metadata.event_payload;
        authoritativeDms = authoritativeMetadata.dms || [];
      }
    } catch (err) {
      console.error('Failed to fetch authoritative metadata:', err);
    }
  }

  const updateMessage = async (channel, ts, existingBlocks, metadataToPreserve) => {
    const updated = existingBlocks.filter(b => b.block_id !== blockId && b.block_id !== statusKey);
    updated.push({
      type: 'section',
      block_id: statusKey,
      text: { type: 'mrkdwn', text: statusText },
    });
    const updatePayload = { channel, ts, blocks: updated, text: statusText };
    // Always use the authoritative metadata to prevent Slack stripping event_payload
    if (authoritativeMetadata) {
      updatePayload.metadata = {
        event_type: channel === metaChannelId ? 'safety_review' : 'safety_review_dm',
        event_payload: authoritativeMetadata,
      };
    }
    await client.chat.update(updatePayload);
  };

  // Update the clicked message (channel or DM)
  try {
    const clickedMsg = await client.conversations.history({
      channel: channel_id,
      latest: message_ts,
      limit: 1,
      inclusive: true,
    });
    if (clickedMsg.messages?.[0]) {
      await updateMessage(channel_id, message_ts, clickedMsg.messages[0].blocks || [], clickedMsg.messages[0].metadata);
    }
  } catch (err) {
    console.error('Failed to update clicked message:', err);
  }

  // If clicked from DM, also update the channel message
  if (metaChannelId && metaChannelTs && channel_id !== metaChannelId) {
    try {
      const channelMsg = await client.conversations.history({
        channel: metaChannelId,
        latest: metaChannelTs,
        limit: 1,
        inclusive: true,
      });
      if (channelMsg.messages?.[0]) {
        await updateMessage(metaChannelId, metaChannelTs, channelMsg.messages[0].blocks || [], channelMsg.messages[0].metadata);
      }
    } catch (err) {
      console.error('Failed to update channel message:', err);
    }
  }

  // Update all other DM messages using authoritative list
  for (const { dmChannelId, ts } of authoritativeDms) {
    if (channel_id === dmChannelId && message_ts === ts) continue;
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
  });

  const channelTs = channelButtonsMsg.ts;

  // ── Send DMs and collect timestamps ────────────────────────────────────

  const dmRecords = [];

  for (const userId of userIdsToDM) {
    try {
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
        });
      } else {
        dmButtonsMsg = await client.chat.postMessage({
          channel: dmChannelId,
          text: 'Awaiting your approval...',
          blocks: [...headerAndDetailBlocks(), ...buildButtonBlocks(isDrone)],
        });
      }

      dmRecords.push({ dmChannelId, ts: dmButtonsMsg.ts });

    } catch (err) {
      console.error(`Failed to DM user ${userId}:`, err);
    }
  }

  // ── Update all messages with full metadata ──────────────────────────────

  const fullPayload = {
    submitter_id: submitter,
    project_name: projectName,
    channel_id: channelId,
    channel_ts: channelTs,
    dms: dmRecords,
  };

  await client.chat.update({
    channel: channelId,
    ts: channelTs,
    blocks: hasMedia
      ? buildButtonBlocks(isDrone)
      : [...headerAndDetailBlocks(), ...buildButtonBlocks(isDrone)],
    text: hasMedia ? 'Awaiting approval...' : '📋 Safety Review Request',
    metadata: {
      event_type: 'safety_review',
      event_payload: fullPayload,
    },
  });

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
          event_payload: fullPayload,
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
        },
        {
          type: 'button',
          action_id: 'not_approved',
          text: { type: 'plain_text', text: '❌ Reject', emoji: true },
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
        },
        {
          type: 'button',
          action_id: 'drone_not_approved',
          text: { type: 'plain_text', text: '❌ Drone Reject', emoji: true },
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