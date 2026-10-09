const config = require('./config.json');
const { App, ExpressReceiver } = require('@slack/bolt');
const axios = require('axios');

const receiver = new ExpressReceiver({
  signingSecret: process.env.SLACK_SIGNING_SECRET,
});

receiver.router.get('/test', (req, res) => {
  res.send('Bot is alive!');
});

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  receiver,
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
app.command('/safetyapprove', async ({ ack, body, client }) => {
  await ack();
  await client.views.open({
    trigger_id: body.trigger_id,
    view: buildModal(),
  });
});

// ─── HANDLE CANCEL BUTTON ────────────────────────────────────────────────────
app.action('cancel_submission', async ({ ack, body, client }) => {
  await ack();

  const reviewer = body.user.id;
  const metadata = body.message.metadata?.event_payload;

  if (!metadata) {
    await client.chat.postEphemeral({
      channel: body.channel.id,
      user: reviewer,
      text: '⛔ Could not find submission data to cancel.',
    });
    return;
  }

  if (reviewer !== metadata.submitter_id) {
    await client.chat.postEphemeral({
      channel: body.channel.id,
      user: reviewer,
      text: '⛔ Only the person who submitted this request can cancel it.',
    });
    return;
  }

  await client.views.open({
    trigger_id: body.trigger_id,
    view: {
      type: 'modal',
      callback_id: 'cancel_confirm_submit',
      private_metadata: JSON.stringify(metadata),
      title: { type: 'plain_text', text: '🚫 Cancel Submission' },
      submit: { type: 'plain_text', text: 'Yes, cancel it' },
      close: { type: 'plain_text', text: 'Go back' },
      blocks: [
        {
          type: 'section',
          text: { type: 'mrkdwn', text: `Are you sure you want to cancel the submission for *${metadata.project_name}*? This cannot be undone.` },
        },
      ],
    },
  });
});

// ─── HANDLE CANCEL CONFIRMATION ──────────────────────────────────────────────
app.view('cancel_confirm_submit', async ({ ack, body, view, client }) => {
  await ack();

  const metadata = JSON.parse(view.private_metadata);
  const { submitter_id, project_name, channel_id, channel_ts, channel_messages, dms } = metadata;

  console.log(`🚫 Submission cancelled: "${project_name}" by ${submitter_id}`);

  // Delete all channel messages
  if (channel_messages) {
    for (const ts of channel_messages) {
      try {
        await client.chat.delete({ channel: channel_id, ts });
      } catch (err) {
        console.error(`Failed to delete channel message ${ts}:`, err);
      }
    }
  } else if (channel_ts) {
    // Fallback for older submissions that only stored buttons ts
    try {
      await client.chat.delete({ channel: channel_id, ts: channel_ts });
    } catch (err) {
      console.error(`Failed to delete channel buttons message:`, err);
    }
  }

  // Delete all DM messages
  for (const { dmChannelId, messages } of dms) {
    if (messages) {
      for (const ts of messages) {
        try {
          await client.chat.delete({ channel: dmChannelId, ts });
        } catch (err) {
          console.error(`Failed to delete DM message ${ts} in ${dmChannelId}:`, err);
        }
      }
    }
  }

  // Update submitter confirmation DM to show cancelled
  if (metadata.confirm_dm_channel && metadata.confirm_dm_ts) {
    try {
      await client.chat.update({
        channel: metadata.confirm_dm_channel,
        ts: metadata.confirm_dm_ts,
        text: `🚫 Your safety review request for *${project_name}* has been cancelled.`,
        blocks: [
          {
            type: 'section',
            text: { type: 'mrkdwn', text: `🚫 Your safety review request for *${project_name}* has been cancelled.` },
          },
        ],
      });
    } catch (err) {
      console.error('Failed to update confirmation DM:', err);
    }
  }
});

// ─── OPEN APPROVAL COMMENT MODAL ─────────────────────────────────────────────
app.action(/^(approved|not_approved|drone_approved|drone_not_approved)$/, async ({ ack, body, action, client }) => {
  await ack();

  const actionId  = action.action_id;
  const channelId = body.channel.id;
  const messageTs = body.message.ts;
  const reviewer  = body.user.id;

  // ── Build authorized user list from config ────────────────────────────
  const authorizedUsers = new Set();

  for (const contact of config.safetyContacts) {
    if (contact.type === 'user') {
      authorizedUsers.add(contact.tag);
    } else if (contact.type === 'usergroup') {
      try {
        const result = await client.usergroups.users.list({ usergroup: contact.tag });
        for (const userId of result.users) authorizedUsers.add(userId);
      } catch (err) {
        console.error(`Failed to expand usergroup ${contact.tag}:`, err);
      }
    }
  }

  if (config.droneApprovalType === 'user') {
    authorizedUsers.add(config.droneApprovalTag);
  } else if (config.droneApprovalType === 'usergroup') {
    try {
      const result = await client.usergroups.users.list({ usergroup: config.droneApprovalTag });
      for (const userId of result.users) authorizedUsers.add(userId);
    } catch (err) {
      console.error(`Failed to expand drone usergroup:`, err);
    }
  }

  if (!authorizedUsers.has(reviewer)) {
    console.log(`⛔ Unauthorized approval attempt by ${reviewer}`);
    await client.chat.postEphemeral({
      channel: channelId,
      user: reviewer,
      text: `⛔ You're not authorized to approve or reject safety asset submissions.`,
    });
    return;
  }

  // Always fetch fresh metadata from channel buttons message
  let metadata = body.message.metadata?.event_payload;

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
    approved:          { title: '✅ Approve',       label: 'Approving these assets. Add an optional comment:' },
    not_approved:      { title: '❌ Reject',         label: 'Rejecting these assets. Add an optional comment:' },
    drone_approved:    { title: '🚁 Drone Approve', label: 'Approving drone content. Add an optional comment:' },
    drone_not_approved:{ title: '❌ Drone Reject',  label: 'Rejecting drone content. Add an optional comment:' },
  };

  const { title, label } = titles[actionId];
  console.log(`🔔 ${reviewer} opening ${actionId} modal`);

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

  const reviewer         = body.user.id;
  const comment          = view.state.values.comment_block?.comment_input?.value || null;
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

  console.log(`${statusText.split('\n')[0]} — project: ${projectName} — reviewer: ${reviewer}`);

  let authoritativeDms      = dms;
  let authoritativeMetadata = original_metadata;

  if (metaChannelId && metaChannelTs) {
    try {
      const channelMsg = await client.conversations.history({
        channel: metaChannelId,
        latest: metaChannelTs,
        limit: 1,
        inclusive: true,
      });
      if (channelMsg.messages?.[0]?.metadata?.event_payload) {
        authoritativeMetadata = channelMsg.messages[0].metadata.event_payload;
        authoritativeDms = authoritativeMetadata.dms || [];
      }
    } catch (err) {
      console.error('Failed to fetch authoritative metadata:', err);
    }
  }

  const updateMessage = async (channel, ts, existingBlocks) => {
    const updated = existingBlocks.filter(b => b.block_id !== blockId && b.block_id !== statusKey);
    updated.push({
      type: 'section',
      block_id: statusKey,
      text: { type: 'mrkdwn', text: statusText },
    });
    const updatePayload = { channel, ts, blocks: updated, text: statusText };
    if (authoritativeMetadata) {
      updatePayload.metadata = {
        event_type: channel === metaChannelId ? 'safety_review' : 'safety_review_dm',
        event_payload: authoritativeMetadata,
      };
    }
    await client.chat.update(updatePayload);
  };

  try {
    const clickedMsg = await client.conversations.history({
      channel: channel_id,
      latest: message_ts,
      limit: 1,
      inclusive: true,
    });
    if (clickedMsg.messages?.[0]) {
      await updateMessage(channel_id, message_ts, clickedMsg.messages[0].blocks || []);
    }
  } catch (err) {
    console.error('Failed to update clicked message:', err);
  }

  if (metaChannelId && metaChannelTs && channel_id !== metaChannelId) {
    try {
      const channelMsg = await client.conversations.history({
        channel: metaChannelId,
        latest: metaChannelTs,
        limit: 1,
        inclusive: true,
      });
      if (channelMsg.messages?.[0]) {
        await updateMessage(metaChannelId, metaChannelTs, channelMsg.messages[0].blocks || []);
      }
    } catch (err) {
      console.error('Failed to update channel message:', err);
    }
  }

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
        await updateMessage(dmChannelId, ts, dmMsg.messages[0].blocks || []);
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
  const values    = view.state.values;
  const submitter = body.user.id;

  const safetyGroups  = values.safety_contact_block?.safety_contact_input?.selected_options || [];
  const isDrone       = values.drone_block.drone_input.selected_options?.length > 0;
  const assetLink     = values.link_block.link_input.value;
  const uploadedFiles = values.file_block?.file_input?.files || [];

  const errors = {};

  if (safetyGroups.length === 0 && !isDrone) {
    errors.safety_contact_block = 'Please select at least one safety contact, or check Drone Content.';
  }

  if (!assetLink && uploadedFiles.length === 0) {
    errors.link_block = 'Please provide a link or upload at least one photo or video.';
  }

  if (Object.keys(errors).length > 0) {
    await ack({ response_action: 'errors', errors });
    return;
  }

  await ack();

  // Run the rest asynchronously so Slack doesn't time out
  setImmediate(async () => {
    try {    } catch (err) {
      console.error('Submission handler error:', err);
    }
  });

  const projectName   = values.project_block.project_input.value;
  console.log(`📋 New submission: "${projectName}" from ${submitter}`);

  const deadline      = values.deadline_block.deadline_input.selected_date;
  const useCase       = values.use_case_block?.use_case_input?.value || null;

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

  const channelMessages = [];

  if (hasMedia) {
    const channelBlocks = [...headerAndDetailBlocks()];
    if (assetLink) {
      channelBlocks.push({ type: 'section', text: { type: 'mrkdwn', text: assetLink } });
    }
    const detailsMsg = await client.chat.postMessage({
      channel: channelId,
      text: '📋 Safety Review Request',
      blocks: channelBlocks,
      unfurl_links: true,
      unfurl_media: true,
    });
    channelMessages.push(detailsMsg.ts);

    if (uploadedFiles.length > 0) {
      const filesMsg = await client.chat.postMessage({
        channel: channelId,
        text: fileLinks(),
        unfurl_links: true,
        unfurl_media: true,
      });
      channelMessages.push(filesMsg.ts);
    }
  }

  const channelButtonsMsg = await client.chat.postMessage({
    channel: channelId,
    text: hasMedia ? 'Awaiting approval...' : '📋 Safety Review Request',
    blocks: hasMedia
      ? buildButtonBlocks(isDrone)
      : [...headerAndDetailBlocks(), ...buildButtonBlocks(isDrone)],
  });
  channelMessages.push(channelButtonsMsg.ts);
  const channelTs = channelButtonsMsg.ts;

  // ── Send DMs and collect timestamps ────────────────────────────────────

  const dmRecords = [];

  for (const userId of userIdsToDM) {
    try {
      const dmChannelResult = await client.conversations.open({ users: userId });
      const dmChannelId = dmChannelResult.channel.id;
      const dmMessages = [];

      if (hasMedia) {
        const dmBlocks = [...headerAndDetailBlocks()];
        if (assetLink) {
          dmBlocks.push({ type: 'section', text: { type: 'mrkdwn', text: assetLink } });
        }
        const dmDetailsMsg = await client.chat.postMessage({
          channel: dmChannelId,
          text: '📋 Safety Review Request',
          blocks: dmBlocks,
          unfurl_links: true,
          unfurl_media: true,
        });
        dmMessages.push(dmDetailsMsg.ts);

        if (uploadedFiles.length > 0) {
          const dmFilesMsg = await client.chat.postMessage({
            channel: dmChannelId,
            text: fileLinks(),
            unfurl_links: true,
            unfurl_media: true,
          });
          dmMessages.push(dmFilesMsg.ts);
        }

        const dmButtonsMsg = await client.chat.postMessage({
          channel: dmChannelId,
          text: 'Awaiting your approval...',
          blocks: buildButtonBlocks(isDrone),
        });
        dmMessages.push(dmButtonsMsg.ts);
      } else {
        const dmButtonsMsg = await client.chat.postMessage({
          channel: dmChannelId,
          text: 'Awaiting your approval...',
          blocks: [...headerAndDetailBlocks(), ...buildButtonBlocks(isDrone)],
        });
        dmMessages.push(dmButtonsMsg.ts);
      }

      dmRecords.push({ dmChannelId, ts: dmMessages[dmMessages.length - 1], messages: dmMessages });

    } catch (err) {
      console.error(`Failed to DM user ${userId}:`, err);
    }
  }

  // ── Send submitter confirmation DM with cancel button ──────────────────

  const confirmMsg = await client.chat.postMessage({
    channel: submitter,
    text: `✅ Your safety review request has been submitted! You'll be notified here when it's reviewed.`,
    blocks: [
      {
        type: 'section',
        text: { type: 'mrkdwn', text: `✅ Your safety review request for *${projectName}* has been submitted! You'll be notified here when it's reviewed.` },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            action_id: 'cancel_submission',
            text: { type: 'plain_text', text: '🚫 Cancel Submission', emoji: true },
            style: 'danger',
          },
        ],
      },
    ],
  });

  // ── Update all messages with full metadata ──────────────────────────────

  const fullPayload = {
    submitter_id: submitter,
    project_name: projectName,
    channel_id: channelId,
    channel_ts: channelTs,
    channel_messages: channelMessages,
    confirm_dm_channel: confirmMsg.channel,
    confirm_dm_ts: confirmMsg.ts,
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

  // Update cancel button metadata
  await client.chat.update({
    channel: confirmMsg.channel,
    ts: confirmMsg.ts,
    blocks: [
      {
        type: 'section',
        text: { type: 'mrkdwn', text: `✅ Your safety review request for *${projectName}* has been submitted! You'll be notified here when it's reviewed.` },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            action_id: 'cancel_submission',
            text: { type: 'plain_text', text: '🚫 Cancel Submission', emoji: true },
            style: 'danger',
          },
        ],
      },
    ],
    text: `✅ Your safety review request for *${projectName}* has been submitted!`,
    metadata: {
      event_type: 'safety_review_cancel',
      event_payload: fullPayload,
    },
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
module.exports = receiver.app;