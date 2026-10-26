const config = require('./config.json');
const { App, ExpressReceiver } = require('@slack/bolt');
const axios = require('axios');

const receiver = new ExpressReceiver({
  signingSecret: process.env.SLACK_SIGNING_SECRET,
  processBeforeResponse: true,
});

receiver.router.get('/test', (req, res) => {
  res.send('Bot is alive!');
});

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  receiver,
});

const db = require('./api/db-helpers');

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

  if (channel_messages) {
    for (const ts of channel_messages) {
      try {
        await client.chat.delete({ channel: channel_id, ts });
      } catch (err) {
        console.error(`Failed to delete channel message ${ts}:`, err);
      }
    }
  } else if (channel_ts) {
    try {
      await client.chat.delete({ channel: channel_id, ts: channel_ts });
    } catch (err) {
      console.error(`Failed to delete channel buttons message:`, err);
    }
  }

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

  const authorizedUserIds = await db.getAllApproverIds();
  const authorizedUsers = new Set(authorizedUserIds);

  if (!authorizedUsers.has(reviewer)) {
    console.log(`⛔ Unauthorized approval attempt by ${reviewer}`);
    await client.chat.postEphemeral({
      channel: channelId,
      user: reviewer,
      text: `⛔ You're not authorized to approve or reject safety asset submissions.`,
    });
    return;
  }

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
// ─── HANDLE GROUP OVERFLOW ACTIONS ───────────────────────────────────────────
app.action(/^group_action_\d+$/, async ({ ack, body, action, client }) => {
  await ack();

  const [actionType, groupId] = action.selected_option.value.split('_');
  const userId = body.user.id;
  const sql = db.getDb();

  if (actionType === 'members') {
    const group = await sql`SELECT * FROM contact_groups WHERE id = ${groupId}`;
    const members = await db.getGroupMembers(groupId);

    const memberBlocks = members.length > 0
      ? members.map(m => ({
          type: 'section',
          text: { type: 'mrkdwn', text: `<@${m.slack_user_id}> ${m.slack_display_name ? `(${m.slack_display_name})` : ''}` },
          accessory: {
            type: 'button',
            action_id: `remove_member_${m.id}`,
            text: { type: 'plain_text', text: 'Remove', emoji: true },
            style: 'danger',
            value: `${m.id}_${groupId}`,
          },
        }))
      : [{ type: 'section', text: { type: 'mrkdwn', text: '_No members yet_' } }];

    await client.views.push({
      trigger_id: body.trigger_id,
      view: {
        type: 'modal',
        callback_id: 'manage_members',
        private_metadata: String(groupId),
        title: { type: 'plain_text', text: group[0].label.substring(0, 24) },
        close: { type: 'plain_text', text: 'Back' },
        blocks: [
          {
            type: 'input',
            block_id: 'new_member_block',
            optional: true,
            label: { type: 'plain_text', text: 'Add member' },
            element: {
              type: 'users_select',
              action_id: 'new_member_input',
              placeholder: { type: 'plain_text', text: 'Select a user...' },
            },
          },
          {
            type: 'actions',
            elements: [
              {
                type: 'button',
                action_id: 'add_member_submit',
                text: { type: 'plain_text', text: 'Add member', emoji: true },
                value: String(groupId),
              },
            ],
          },
          { type: 'divider' },
          {
            type: 'section',
            text: { type: 'mrkdwn', text: '*Current members:*' },
          },
          ...memberBlocks,
        ],
      },
    });
  } else if (actionType === 'rename') {
    const group = await sql`SELECT * FROM contact_groups WHERE id = ${groupId}`;
    await client.views.push({
      trigger_id: body.trigger_id,
      view: {
        type: 'modal',
        callback_id: 'rename_group_submit',
        private_metadata: String(groupId),
        title: { type: 'plain_text', text: 'Rename Group' },
        submit: { type: 'plain_text', text: 'Save' },
        close: { type: 'plain_text', text: 'Cancel' },
        blocks: [
          {
            type: 'input',
            block_id: 'new_name_block',
            label: { type: 'plain_text', text: 'Group name' },
            element: {
              type: 'plain_text_input',
              action_id: 'new_name_input',
              initial_value: group[0].label,
            },
          },
        ],
      },
    });
  } else if (actionType === 'delete') {
    const group = await sql`SELECT * FROM contact_groups WHERE id = ${groupId}`;
    await client.views.push({
      trigger_id: body.trigger_id,
      view: {
        type: 'modal',
        callback_id: 'delete_group_submit',
        private_metadata: String(groupId),
        title: { type: 'plain_text', text: 'Delete Group' },
        submit: { type: 'plain_text', text: 'Yes, delete' },
        close: { type: 'plain_text', text: 'Cancel' },
        blocks: [
          {
            type: 'section',
            text: { type: 'mrkdwn', text: `Are you sure you want to delete *${group[0].label}*? All members will be removed.` },
          },
        ],
      },
    });
  }
});

// ─── HANDLE ADD GROUP BUTTONS ─────────────────────────────────────────────────
app.action(/^add_group_(safety_contact|drone_approver|admin)$/, async ({ ack, body, action, client }) => {
  await ack();
  const groupType = action.action_id.replace('add_group_', '');

  await client.views.push({
    trigger_id: body.trigger_id,
    view: {
      type: 'modal',
      callback_id: 'add_group_submit',
      private_metadata: groupType,
      title: { type: 'plain_text', text: 'Add Group' },
      submit: { type: 'plain_text', text: 'Create' },
      close: { type: 'plain_text', text: 'Cancel' },
      blocks: [
        {
          type: 'input',
          block_id: 'group_name_block',
          label: { type: 'plain_text', text: 'Group name' },
          element: {
            type: 'plain_text_input',
            action_id: 'group_name_input',
            placeholder: { type: 'plain_text', text: 'e.g. Georgia: Mission Critical' },
          },
        },
      ],
    },
  });
});

// ─── HANDLE ADD GROUP SUBMIT ──────────────────────────────────────────────────
app.view('add_group_submit', async ({ ack, body, view, client }) => {
  await ack();
  const groupType = view.private_metadata;
  const label = view.state.values.group_name_block.group_name_input.value;
  const userId = body.user.id;
  const sql = db.getDb();

  await sql`INSERT INTO contact_groups (label, type) VALUES (${label}, ${groupType})`;
  await db.logAdminAction(userId, 'add_group', { label, type: groupType });

  console.log(`⚙️ Admin ${userId} added group: ${label} (${groupType})`);
});

// ─── HANDLE RENAME GROUP SUBMIT ───────────────────────────────────────────────
app.view('rename_group_submit', async ({ ack, body, view, client }) => {
  await ack();
  const groupId = view.private_metadata;
  const newLabel = view.state.values.new_name_block.new_name_input.value;
  const userId = body.user.id;
  const sql = db.getDb();

  await sql`UPDATE contact_groups SET label = ${newLabel} WHERE id = ${groupId}`;
  await db.logAdminAction(userId, 'rename_group', { groupId, newLabel });

  console.log(`⚙️ Admin ${userId} renamed group ${groupId} to: ${newLabel}`);
});

// ─── HANDLE DELETE GROUP SUBMIT ───────────────────────────────────────────────
app.view('delete_group_submit', async ({ ack, body, view, client }) => {
  await ack();
  const groupId = view.private_metadata;
  const userId = body.user.id;
  const sql = db.getDb();

  await sql`DELETE FROM contact_groups WHERE id = ${groupId}`;
  await db.logAdminAction(userId, 'delete_group', { groupId });

  console.log(`⚙️ Admin ${userId} deleted group ${groupId}`);
});

// ─── HANDLE ADD MEMBER ────────────────────────────────────────────────────────
app.action('add_member_submit', async ({ ack, body, action, client }) => {
  await ack();

  const groupId = action.value;
  const userId = body.user.id;
  const selectedUser = body.view.state.values.new_member_block?.new_member_input?.selected_user;

  if (!selectedUser) return;

  const sql = db.getDb();

  // Get display name
  try {
    const userInfo = await client.users.info({ user: selectedUser });
    const displayName = userInfo.user?.real_name || selectedUser;

    await sql`
      INSERT INTO contact_group_members (group_id, slack_user_id, slack_display_name)
      VALUES (${groupId}, ${selectedUser}, ${displayName})
      ON CONFLICT (group_id, slack_user_id) DO NOTHING
    `;
    await db.logAdminAction(userId, 'add_member', { groupId, slackUserId: selectedUser, displayName });
    console.log(`⚙️ Admin ${userId} added member ${selectedUser} to group ${groupId}`);
  } catch (err) {
    console.error('Failed to add member:', err);
  }
});

// ─── HANDLE REMOVE MEMBER ─────────────────────────────────────────────────────
app.action(/^remove_member_\d+$/, async ({ ack, body, action, client }) => {
  await ack();

  const [memberId, groupId] = action.value.split('_');
  const userId = body.user.id;
  const sql = db.getDb();

  await sql`DELETE FROM contact_group_members WHERE id = ${memberId}`;
  await db.logAdminAction(userId, 'remove_member', { memberId, groupId });

  console.log(`⚙️ Admin ${userId} removed member ${memberId} from group ${groupId}`);
});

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

  const projectName   = values.project_block.project_input.value;
  const deadline      = values.deadline_block.deadline_input.selected_date;
  const useCase       = values.use_case_block?.use_case_input?.value || null;

  // Save to database BEFORE ack
  console.log('Attempting database save...');
  try {
    const { neon } = require('@neondatabase/serverless');
    const sql = neon(process.env.DATABASE_URL);
    await sql`
      INSERT INTO submissions (
        submitter_id, project_name, deadline, safety_groups,
        is_drone, use_case, asset_link, uploaded_files, status
      ) VALUES (
        ${submitter}, ${projectName}, ${deadline}, ${JSON.stringify(safetyGroups)},
        ${isDrone}, ${useCase}, ${assetLink}, ${JSON.stringify(uploadedFiles)}, 'pending'
      )
    `;
    console.log(`✅ Submission saved to database: "${projectName}"`);
  } catch (err) {
    console.error('Database save failed:', err.message);
  }

  await ack();
  console.log(`📋 New submission: "${projectName}" from ${submitter}`);
});

// ─── ADMIN PANEL HELPERS ──────────────────────────────────────────────────────
const buildAdminView = async () => {
  const sql = db.getDb();
  const groups = await sql`
    SELECT g.id, g.label, g.type, COUNT(m.id)::int as member_count
    FROM contact_groups g
    LEFT JOIN contact_group_members m ON m.group_id = g.id
    GROUP BY g.id
    ORDER BY g.type, g.label
  `;

  const safetyGroups = groups.filter(g => g.type === 'safety_contact');
  const droneGroups  = groups.filter(g => g.type === 'drone_approver');
  const adminGroups  = groups.filter(g => g.type === 'admin');

  const buildGroupBlocks = (groups) => {
    if (groups.length === 0) {
      return [{ type: 'section', text: { type: 'mrkdwn', text: '_No groups yet_' } }];
    }
    return groups.map(g => ({
      type: 'section',
      text: { type: 'mrkdwn', text: `*${g.label}* — ${g.member_count} member${g.member_count !== 1 ? 's' : ''}` },
      accessory: {
        type: 'overflow',
        action_id: `group_action_${g.id}`,
        options: [
          { text: { type: 'plain_text', text: '👥 Manage members' }, value: `members_${g.id}` },
          { text: { type: 'plain_text', text: '✏️ Rename' },          value: `rename_${g.id}` },
          { text: { type: 'plain_text', text: '🗑️ Delete group' },    value: `delete_${g.id}` },
        ],
      },
    }));
  };

  return {
    type: 'modal',
    callback_id: 'admin_panel',
    title: { type: 'plain_text', text: '⚙️ Manage Contacts' },
    close: { type: 'plain_text', text: 'Close' },
    blocks: [
      {
        type: 'section',
        text: { type: 'mrkdwn', text: '*Safety Contact Groups*' },
        accessory: {
          type: 'button',
          action_id: 'add_group_safety_contact',
          text: { type: 'plain_text', text: '+ Add group', emoji: true },
        },
      },
      ...buildGroupBlocks(safetyGroups),
      { type: 'divider' },
      {
        type: 'section',
        text: { type: 'mrkdwn', text: '*Drone Approver Groups*' },
        accessory: {
          type: 'button',
          action_id: 'add_group_drone_approver',
          text: { type: 'plain_text', text: '+ Add group', emoji: true },
        },
      },
      ...buildGroupBlocks(droneGroups),
      { type: 'divider' },
      {
        type: 'section',
        text: { type: 'mrkdwn', text: '*Admin Groups*' },
        accessory: {
          type: 'button',
          action_id: 'add_group_admin',
          text: { type: 'plain_text', text: '+ Add group', emoji: true },
        },
      },
      ...buildGroupBlocks(adminGroups),
    ],
  };
};

const buildMembersView = async (groupId) => {
  const sql = db.getDb();
  const group   = await sql`SELECT * FROM contact_groups WHERE id = ${groupId}`;
  const members = await db.getGroupMembers(groupId);

  const memberBlocks = members.length > 0
    ? members.map(m => ({
        type: 'section',
        text: { type: 'mrkdwn', text: `<@${m.slack_user_id}>${m.slack_display_name ? ` (${m.slack_display_name})` : ''}` },
        accessory: {
          type: 'button',
          action_id: `remove_member_${m.id}`,
          text: { type: 'plain_text', text: 'Remove', emoji: true },
          style: 'danger',
          value: `${m.id}_${groupId}`,
        },
      }))
    : [{ type: 'section', text: { type: 'mrkdwn', text: '_No members yet_' } }];

  return {
    type: 'modal',
    callback_id: 'manage_members',
    private_metadata: String(groupId),
    title: { type: 'plain_text', text: group[0].label.substring(0, 24) },
    close: { type: 'plain_text', text: 'Back' },
    blocks: [
      {
        type: 'input',
        block_id: 'new_member_block',
        optional: true,
        label: { type: 'plain_text', text: 'Add member' },
        element: {
          type: 'users_select',
          action_id: 'new_member_input',
          placeholder: { type: 'plain_text', text: 'Select a user...' },
        },
      },
      {
        type: 'actions',
        elements: [
          {
            type: 'button',
            action_id: 'add_member_submit',
            text: { type: 'plain_text', text: 'Add member', emoji: true },
            value: String(groupId),
          },
        ],
      },
      { type: 'divider' },
      { type: 'section', text: { type: 'mrkdwn', text: '*Current members:*' } },
      ...memberBlocks,
    ],
  };
};

// ─── ADMIN SLASH COMMAND ──────────────────────────────────────────────────────
app.command('/safetyadmin', async ({ ack, body, client }) => {
  await ack();

  const userId = body.user_id;

  const viewResult = await client.views.open({
    trigger_id: body.trigger_id,
    view: {
      type: 'modal',
      callback_id: 'admin_panel',
      title: { type: 'plain_text', text: '⚙️ Manage Contacts' },
      close: { type: 'plain_text', text: 'Close' },
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'Loading...' } }],
    },
  });

  const viewId = viewResult.view.id;
  const sql    = db.getDb();

  const adminCheck = await sql`
    SELECT m.id FROM contact_group_members m
    JOIN contact_groups g ON g.id = m.group_id
    WHERE g.type = 'admin' AND m.slack_user_id = ${userId}
    LIMIT 1
  `;

  if (adminCheck.length === 0) {
    await client.views.update({
      view_id: viewId,
      view: {
        type: 'modal',
        callback_id: 'admin_panel',
        title: { type: 'plain_text', text: '⚙️ Manage Contacts' },
        close: { type: 'plain_text', text: 'Close' },
        blocks: [{ type: 'section', text: { type: 'mrkdwn', text: '⛔ You don\'t have permission to manage safety contacts.' } }],
      },
    });
    return;
  }

  await client.views.update({ view_id: viewId, view: await buildAdminView() });
});

// ─── HANDLE GROUP OVERFLOW ACTIONS ───────────────────────────────────────────
app.action(/^group_action_\d+$/, async ({ ack, body, action, client }) => {
  await ack();

  const [actionType, groupId] = action.selected_option.value.split('_');
  const userId = body.user.id;
  const sql    = db.getDb();

  if (actionType === 'members') {
    await client.views.push({
      trigger_id: body.trigger_id,
      view: {
        type: 'modal',
        callback_id: 'manage_members',
        private_metadata: String(groupId),
        title: { type: 'plain_text', text: 'Loading...' },
        close: { type: 'plain_text', text: 'Back' },
        blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'Loading members...' } }],
      },
    });

    // Can't update a pushed view without view_id — use push directly with full content
    // instead, rebuild with full content from the start
    await client.views.push({
      trigger_id: body.trigger_id,
      view: await buildMembersView(groupId),
    });

  } else if (actionType === 'rename') {
    const group = await sql`SELECT * FROM contact_groups WHERE id = ${groupId}`;
    await client.views.push({
      trigger_id: body.trigger_id,
      view: {
        type: 'modal',
        callback_id: 'rename_group_submit',
        private_metadata: String(groupId),
        title: { type: 'plain_text', text: 'Rename Group' },
        submit: { type: 'plain_text', text: 'Save' },
        close: { type: 'plain_text', text: 'Cancel' },
        blocks: [
          {
            type: 'input',
            block_id: 'new_name_block',
            label: { type: 'plain_text', text: 'Group name' },
            element: {
              type: 'plain_text_input',
              action_id: 'new_name_input',
              initial_value: group[0].label,
            },
          },
        ],
      },
    });

  } else if (actionType === 'delete') {
    const group = await sql`SELECT * FROM contact_groups WHERE id = ${groupId}`;
    await client.views.push({
      trigger_id: body.trigger_id,
      view: {
        type: 'modal',
        callback_id: 'delete_group_submit',
        private_metadata: String(groupId),
        title: { type: 'plain_text', text: 'Delete Group' },
        submit: { type: 'plain_text', text: 'Yes, delete' },
        close: { type: 'plain_text', text: 'Cancel' },
        blocks: [
          {
            type: 'section',
            text: { type: 'mrkdwn', text: `Are you sure you want to delete *${group[0].label}*? All members will be removed.` },
          },
        ],
      },
    });
  }
});

// ─── HANDLE ADD GROUP BUTTONS ─────────────────────────────────────────────────
app.action(/^add_group_(safety_contact|drone_approver|admin)$/, async ({ ack, body, action, client }) => {
  await ack();
  const groupType = action.action_id.replace('add_group_', '');

  await client.views.push({
    trigger_id: body.trigger_id,
    view: {
      type: 'modal',
      callback_id: 'add_group_submit',
      private_metadata: groupType,
      title: { type: 'plain_text', text: 'Add Group' },
      submit: { type: 'plain_text', text: 'Create' },
      close: { type: 'plain_text', text: 'Cancel' },
      blocks: [
        {
          type: 'input',
          block_id: 'group_name_block',
          label: { type: 'plain_text', text: 'Group name' },
          element: {
            type: 'plain_text_input',
            action_id: 'group_name_input',
            placeholder: { type: 'plain_text', text: 'e.g. Georgia: Mission Critical' },
          },
        },
      ],
    },
  });
});

// ─── HANDLE ADD GROUP SUBMIT ──────────────────────────────────────────────────
app.view('add_group_submit', async ({ ack, body, view, client }) => {
  await ack();

  const groupType = view.private_metadata;
  const label     = view.state.values.group_name_block.group_name_input.value;
  const userId    = body.user.id;
  const sql       = db.getDb();

  await sql`INSERT INTO contact_groups (label, type) VALUES (${label}, ${groupType})`;
  await db.logAdminAction(userId, 'add_group', { label, type: groupType });
  console.log(`⚙️ Admin ${userId} added group: ${label} (${groupType})`);

  // Update the parent admin panel view with fresh data
  if (body.view.root_view_id) {
    await client.views.update({
      view_id: body.view.root_view_id,
      view: await buildAdminView(),
    });
  }
});

// ─── HANDLE RENAME GROUP SUBMIT ───────────────────────────────────────────────
app.view('rename_group_submit', async ({ ack, body, view, client }) => {
  await ack();

  const groupId  = view.private_metadata;
  const newLabel = view.state.values.new_name_block.new_name_input.value;
  const userId   = body.user.id;
  const sql      = db.getDb();

  await sql`UPDATE contact_groups SET label = ${newLabel} WHERE id = ${groupId}`;
  await db.logAdminAction(userId, 'rename_group', { groupId, newLabel });
  console.log(`⚙️ Admin ${userId} renamed group ${groupId} to: ${newLabel}`);

  if (body.view.root_view_id) {
    await client.views.update({
      view_id: body.view.root_view_id,
      view: await buildAdminView(),
    });
  }
});

// ─── HANDLE DELETE GROUP SUBMIT ───────────────────────────────────────────────
app.view('delete_group_submit', async ({ ack, body, view, client }) => {
  await ack();

  const groupId = view.private_metadata;
  const userId  = body.user.id;
  const sql     = db.getDb();

  await sql`DELETE FROM contact_groups WHERE id = ${groupId}`;
  await db.logAdminAction(userId, 'delete_group', { groupId });
  console.log(`⚙️ Admin ${userId} deleted group ${groupId}`);

  if (body.view.root_view_id) {
    await client.views.update({
      view_id: body.view.root_view_id,
      view: await buildAdminView(),
    });
  }
});

// ─── HANDLE ADD MEMBER ────────────────────────────────────────────────────────
app.action('add_member_submit', async ({ ack, body, action, client }) => {
  await ack();

  const groupId      = action.value;
  const userId       = body.user.id;
  const selectedUser = body.view.state.values.new_member_block?.new_member_input?.selected_user;

  if (!selectedUser) return;

  const sql = db.getDb();

  try {
    const userInfo    = await client.users.info({ user: selectedUser });
    const displayName = userInfo.user?.real_name || selectedUser;

    await sql`
      INSERT INTO contact_group_members (group_id, slack_user_id, slack_display_name)
      VALUES (${groupId}, ${selectedUser}, ${displayName})
      ON CONFLICT (group_id, slack_user_id) DO NOTHING
    `;
    await db.logAdminAction(userId, 'add_member', { groupId, slackUserId: selectedUser, displayName });
    console.log(`⚙️ Admin ${userId} added member ${selectedUser} to group ${groupId}`);

    // Refresh the members view
    await client.views.update({
      view_id: body.view.id,
      view: await buildMembersView(groupId),
    });
  } catch (err) {
    console.error('Failed to add member:', err);
  }
});

// ─── HANDLE REMOVE MEMBER ─────────────────────────────────────────────────────
app.action(/^remove_member_\d+$/, async ({ ack, body, action, client }) => {
  await ack();

  const [memberId, groupId] = action.value.split('_');
  const userId              = body.user.id;
  const sql                 = db.getDb();

  await sql`DELETE FROM contact_group_members WHERE id = ${memberId}`;
  await db.logAdminAction(userId, 'remove_member', { memberId, groupId });
  console.log(`⚙️ Admin ${userId} removed member ${memberId} from group ${groupId}`);

  // Refresh the members view
  await client.views.update({
    view_id: body.view.id,
    view: await buildMembersView(groupId),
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
            {
        type: 'actions',
        block_id: 'admin_block',
        elements: [
          {
            type: 'button',
            action_id: 'open_admin_panel',
            text: { type: 'plain_text', text: '⚙️ Admin Settings', emoji: true },
          },
        ],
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

// ─── ADMIN SLASH COMMAND ─────────────────────────────────────────────────────
app.command('/safetyadmin', async ({ ack, body, client }) => {
  await ack();

  const userId = body.user_id;

  // Open modal immediately
  const viewResult = await client.views.open({
    trigger_id: body.trigger_id,
    view: {
      type: 'modal',
      callback_id: 'admin_panel',
      title: { type: 'plain_text', text: '⚙️ Manage Contacts' },
      close: { type: 'plain_text', text: 'Close' },
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'Loading...' } }],
    },
  });

  const viewId = viewResult.view.id;
  const sql = db.getDb();

  // Check admin access
  const adminCheck = await sql`
    SELECT m.id FROM contact_group_members m
    JOIN contact_groups g ON g.id = m.group_id
    WHERE g.type = 'admin' AND m.slack_user_id = ${userId}
    LIMIT 1
  `;

  if (adminCheck.length === 0) {
    await client.views.update({
      view_id: viewId,
      view: {
        type: 'modal',
        callback_id: 'admin_panel',
        title: { type: 'plain_text', text: '⚙️ Manage Contacts' },
        close: { type: 'plain_text', text: 'Close' },
        blocks: [
          { type: 'section', text: { type: 'mrkdwn', text: '⛔ You don\'t have permission to manage safety contacts.' } },
        ],
      },
    });
    return;
  }

  const groups = await sql`
    SELECT g.id, g.label, g.type, COUNT(m.id)::int as member_count
    FROM contact_groups g
    LEFT JOIN contact_group_members m ON m.group_id = g.id
    GROUP BY g.id
    ORDER BY g.type, g.label
  `;

  const safetyGroups = groups.filter(g => g.type === 'safety_contact');
  const droneGroups = groups.filter(g => g.type === 'drone_approver');
  const adminGroups = groups.filter(g => g.type === 'admin');

  const buildGroupBlocks = (groups) => {
    if (groups.length === 0) {
      return [{ type: 'section', text: { type: 'mrkdwn', text: '_No groups yet_' } }];
    }
    return groups.map(g => ({
      type: 'section',
      text: { type: 'mrkdwn', text: `*${g.label}* — ${g.member_count} member${g.member_count !== 1 ? 's' : ''}` },
      accessory: {
        type: 'overflow',
        action_id: `group_action_${g.id}`,
        options: [
          { text: { type: 'plain_text', text: '👥 Manage members' }, value: `members_${g.id}` },
          { text: { type: 'plain_text', text: '✏️ Rename' }, value: `rename_${g.id}` },
          { text: { type: 'plain_text', text: '🗑️ Delete group' }, value: `delete_${g.id}` },
        ],
      },
    }));
  };

  await client.views.update({
    view_id: viewId,
    view: {
      type: 'modal',
      callback_id: 'admin_panel',
      title: { type: 'plain_text', text: '⚙️ Manage Contacts' },
      close: { type: 'plain_text', text: 'Close' },
      blocks: [
        {
          type: 'section',
          text: { type: 'mrkdwn', text: '*Safety Contact Groups*' },
          accessory: {
            type: 'button',
            action_id: 'add_group_safety_contact',
            text: { type: 'plain_text', text: '+ Add group', emoji: true },
          },
        },
        ...buildGroupBlocks(safetyGroups),
        { type: 'divider' },
        {
          type: 'section',
          text: { type: 'mrkdwn', text: '*Drone Approver Groups*' },
          accessory: {
            type: 'button',
            action_id: 'add_group_drone_approver',
            text: { type: 'plain_text', text: '+ Add group', emoji: true },
          },
        },
        ...buildGroupBlocks(droneGroups),
        { type: 'divider' },
        {
          type: 'section',
          text: { type: 'mrkdwn', text: '*Admin Groups*' },
          accessory: {
            type: 'button',
            action_id: 'add_group_admin',
            text: { type: 'plain_text', text: '+ Add group', emoji: true },
          },
        },
        ...buildGroupBlocks(adminGroups),
      ],
    },
  });
});
// ─── EXPORT ───────────────────────────────────────────────────────────────────
module.exports = receiver.app;