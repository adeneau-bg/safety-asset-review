const { App, ExpressReceiver } = require('@slack/bolt');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

const receiver = new ExpressReceiver({
  signingSecret: process.env.SLACK_SIGNING_SECRET,
});

receiver.router.get('/health', (req, res) => {
  res.send('Bot is alive!');
});

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  receiver,
});

// ─── CONFIG HELPERS ───────────────────────────────────────────────────────────
const getConfig = () => {
  delete require.cache[require.resolve('./config.json')];
  return require('./config.json');
};

const isAdmin = (userId) => {
  const config = getConfig();
  // Check adminUsers array
  if (config.adminUsers?.includes(userId)) return true;
  // Also check admin groups
  const adminGroups = config.groups?.admin || [];
  return adminGroups.some(g => g.members?.some(m => m.id === userId));
};

const getAllApproverIds = () => {
  const config = getConfig();
  const ids = new Set();
  const safetyGroups = config.groups?.safety_contact || [];
  const droneGroups  = config.groups?.drone_approver || [];
  [...safetyGroups, ...droneGroups].forEach(g => {
    g.members?.forEach(m => ids.add(m.id));
  });
  return [...ids];
};

// ─── GITHUB CONFIG UPDATE ─────────────────────────────────────────────────────
const updateConfig = async (newConfig) => {
  const content = Buffer.from(JSON.stringify(newConfig, null, 2)).toString('base64');

  // Get current SHA
  const shaRes = await axios.get(
    'https://api.github.com/repos/adeneau-bg/safety-asset-review/contents/config.json',
    { headers: { Authorization: `token ${process.env.GITHUB_TOKEN}` } }
  );
  const sha = shaRes.data.sha;

  // Push update
  await axios.put(
    'https://api.github.com/repos/adeneau-bg/safety-asset-review/contents/config.json',
    {
      message: 'Update contacts via Slack App Home',
      content,
      sha,
    },
    { headers: { Authorization: `token ${process.env.GITHUB_TOKEN}` } }
  );
};

// ─── BUILD HOME VIEW ──────────────────────────────────────────────────────────
const buildHomeView = (userId) => {
  const config = getConfig();
  const admin  = isAdmin(userId);

  const safetyGroups = config.groups?.safety_contact || [];
  const droneGroups  = config.groups?.drone_approver || [];
  const adminGroups  = config.groups?.admin || [];

  const buildGroupBlocks = (groups, type) => {
    if (groups.length === 0) {
      return [{ type: 'section', text: { type: 'mrkdwn', text: '_No groups yet_' } }];
    }
    return groups.map(g => ({
      type: 'section',
      text: { type: 'mrkdwn', text: `*${g.label}*${g.members?.length > 0 ? `\n${g.members.map(m => `<@${m.id}>`).join('  ')}` : '\n_No members_'}` },
      ...(admin ? {
        accessory: {
          type: 'overflow',
          action_id: `group_action_${g.id}`,
          options: [
            { text: { type: 'plain_text', text: '👥 Manage members' }, value: JSON.stringify({action:'members',groupId:g.id,groupType:type}) },
            { text: { type: 'plain_text', text: '✏️ Rename' },          value: JSON.stringify({action:'rename',groupId:g.id,groupType:type}) },
            { text: { type: 'plain_text', text: '🗑️ Delete group' },    value: JSON.stringify({action:'delete',groupId:g.id,groupType:type}) },
          ],
        }
      } : {}),
    }));
  };

  const blocks = [
    {
      type: 'header',
      text: { type: 'plain_text', text: '🛡️ Safety Asset Review', emoji: true },
    },
    {
      type: 'section',
      text: { type: 'mrkdwn', text: 'Use `/safetyapprove` to submit assets for review.' },
    },
    { type: 'divider' },
    {
      type: 'section',
      text: { type: 'mrkdwn', text: '*Safety Contact Groups*' },
      ...(admin ? {
        accessory: {
          type: 'button',
          action_id: 'add_group_safety_contact',
          text: { type: 'plain_text', text: '+ Add group', emoji: true },
        }
      } : {}),
    },
    ...buildGroupBlocks(safetyGroups, 'safety_contact'),
    { type: 'divider' },
    {
      type: 'section',
      text: { type: 'mrkdwn', text: '*Drone Approver Groups*' },
      ...(admin ? {
        accessory: {
          type: 'button',
          action_id: 'add_group_drone_approver',
          text: { type: 'plain_text', text: '+ Add group', emoji: true },
        }
      } : {}),
    },
    ...buildGroupBlocks(droneGroups, 'drone_approver'),
    { type: 'divider' },
    {
      type: 'section',
      text: { type: 'mrkdwn', text: '*Admin Groups*' },
      ...(admin ? {
        accessory: {
          type: 'button',
          action_id: 'add_group_admin',
          text: { type: 'plain_text', text: '+ Add group', emoji: true },
        }
      } : {}),
    },
    ...buildGroupBlocks(adminGroups, 'admin'),
  ];

  if (admin) {
    blocks.push(
      { type: 'divider' },
      {
        type: 'context',
        elements: [{ type: 'mrkdwn', text: '⚠️ Changes take 1-2 minutes to apply while the app redeploys.' }],
      }
    );
  }

  return { type: 'home', blocks };
};

// ─── APP HOME OPENED ──────────────────────────────────────────────────────────
app.event('app_home_opened', async ({ event, client }) => {
  try {
    await client.views.publish({
      user_id: event.user,
      view: buildHomeView(event.user),
    });
  } catch (err) {
    console.error('app_home_opened error:', err);
  }
});

// ─── DEBUG: catch all actions ────────────────────────────────────────────────
app.action(/.*/, async ({ ack, body, action }) => {
  console.log('ACTION RECEIVED:', action?.action_id, action?.type);
  await ack();
});

// ─── GROUP OVERFLOW ACTIONS ───────────────────────────────────────────────────
app.action(/^group_action_/, async ({ ack, body, action, client }) => {
  await ack();

  const { action: actionType, groupId, groupType } = JSON.parse(action.selected_option.value);
  console.log(`group_action triggered: ${actionType} ${groupId} ${groupType} by ${body.user.id}`);
  const userId = body.user.id;

  if (!isAdmin(userId)) return;

  const config = getConfig();
  const groups = config.groups[groupType] || [];
  const group  = groups.find(g => g.id === groupId);
  if (!group) return;

  if (actionType === 'members') {
    const memberBlocks = group.members?.length > 0
      ? group.members.map(m => ({
          type: 'section',
          text: { type: 'mrkdwn', text: `<@${m.id}> (${m.name})` },
          accessory: {
            type: 'button',
            action_id: 'remove_member',
            text: { type: 'plain_text', text: 'Remove', emoji: true },
            style: 'danger',
            value: JSON.stringify({ groupId, groupType, memberId: m.id }),
          },
        }))
      : [{ type: 'section', text: { type: 'mrkdwn', text: '_No members yet_' } }];

    await client.views.open({
      trigger_id: body.trigger_id,
      view: {
        type: 'modal',
        callback_id: 'manage_members_modal',
        private_metadata: JSON.stringify({ groupId, groupType, adminUserId: userId }),
        title: { type: 'plain_text', text: group.label.substring(0, 24) },
        close: { type: 'plain_text', text: 'Close' },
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
            elements: [{
              type: 'button',
              action_id: 'add_member_submit',
              text: { type: 'plain_text', text: 'Add member', emoji: true },
              value: JSON.stringify({ groupId, groupType }),
            }],
          },
          { type: 'divider' },
          { type: 'section', text: { type: 'mrkdwn', text: '*Current members:*' } },
          ...memberBlocks,
        ],
      },
    });

  } else if (actionType === 'rename') {
    await client.views.open({
      trigger_id: body.trigger_id,
      view: {
        type: 'modal',
        callback_id: 'rename_group_modal',
        private_metadata: JSON.stringify({ groupId, groupType, adminUserId: userId }),
        title: { type: 'plain_text', text: 'Rename Group' },
        submit: { type: 'plain_text', text: 'Save' },
        close: { type: 'plain_text', text: 'Cancel' },
        blocks: [{
          type: 'input',
          block_id: 'new_name_block',
          label: { type: 'plain_text', text: 'Group name' },
          element: {
            type: 'plain_text_input',
            action_id: 'new_name_input',
            initial_value: group.label,
          },
        }],
      },
    });

  } else if (actionType === 'delete') {
    await client.views.open({
      trigger_id: body.trigger_id,
      view: {
        type: 'modal',
        callback_id: 'delete_group_modal',
        private_metadata: JSON.stringify({ groupId, groupType, adminUserId: userId }),
        title: { type: 'plain_text', text: 'Delete Group' },
        submit: { type: 'plain_text', text: 'Yes, delete' },
        close: { type: 'plain_text', text: 'Cancel' },
        blocks: [{
          type: 'section',
          text: { type: 'mrkdwn', text: `Are you sure you want to delete *${group.label}*?` },
        }],
      },
    });
  }
});

// ─── ADD GROUP BUTTONS ────────────────────────────────────────────────────────
app.action(/^add_group_(safety_contact|drone_approver|admin)$/, async ({ ack, body, action, client }) => {
  await ack();
  if (!isAdmin(body.user.id)) return;

  const groupType = action.action_id.replace('add_group_', '');

  await client.views.open({
    trigger_id: body.trigger_id,
    view: {
      type: 'modal',
      callback_id: 'add_group_modal',
      private_metadata: JSON.stringify({ groupType, adminUserId: body.user.id }),
      title: { type: 'plain_text', text: 'Add Group' },
      submit: { type: 'plain_text', text: 'Create' },
      close: { type: 'plain_text', text: 'Cancel' },
      blocks: [{
        type: 'input',
        block_id: 'group_name_block',
        label: { type: 'plain_text', text: 'Group name' },
        element: {
          type: 'plain_text_input',
          action_id: 'group_name_input',
          placeholder: { type: 'plain_text', text: 'e.g. Georgia: Mission Critical' },
        },
      }],
    },
  });
});

// ─── ADD GROUP SUBMIT ─────────────────────────────────────────────────────────
app.view('add_group_modal', async ({ ack, body, view, client }) => {
  await ack();
  const { groupType, adminUserId } = JSON.parse(view.private_metadata);
  const label = view.state.values.group_name_block.group_name_input.value;

  const config = getConfig();
  const id = `${groupType.substring(0,2)}_${Date.now()}`;
  config.groups[groupType] = config.groups[groupType] || [];
  config.groups[groupType].push({ id, label, members: [] });

  try {
    await updateConfig(config);
    console.log(`⚙️ Admin ${adminUserId} added group: ${label} (${groupType})`);
    await client.views.publish({ user_id: adminUserId, view: buildHomeView(adminUserId) });
  } catch (err) {
    console.error('Failed to add group:', err);
  }
});

// ─── RENAME GROUP SUBMIT ──────────────────────────────────────────────────────
app.view('rename_group_modal', async ({ ack, body, view, client }) => {
  await ack();
  const { groupId, groupType, adminUserId } = JSON.parse(view.private_metadata);
  const newLabel = view.state.values.new_name_block.new_name_input.value;

  const config = getConfig();
  const group  = config.groups[groupType]?.find(g => g.id === groupId);
  if (group) group.label = newLabel;

  try {
    await updateConfig(config);
    console.log(`⚙️ Admin ${adminUserId} renamed group ${groupId} to: ${newLabel}`);
    await client.views.publish({ user_id: adminUserId, view: buildHomeView(adminUserId) });
  } catch (err) {
    console.error('Failed to rename group:', err);
  }
});

// ─── DELETE GROUP SUBMIT ──────────────────────────────────────────────────────
app.view('delete_group_modal', async ({ ack, body, view, client }) => {
  await ack();
  const { groupId, groupType, adminUserId } = JSON.parse(view.private_metadata);

  const config = getConfig();
  config.groups[groupType] = config.groups[groupType]?.filter(g => g.id !== groupId) || [];

  try {
    await updateConfig(config);
    console.log(`⚙️ Admin ${adminUserId} deleted group ${groupId}`);
    await client.views.publish({ user_id: adminUserId, view: buildHomeView(adminUserId) });
  } catch (err) {
    console.error('Failed to delete group:', err);
  }
});

// ─── ADD MEMBER ───────────────────────────────────────────────────────────────
app.action('add_member_submit', async ({ ack, body, action, client }) => {
  await ack();
  const { groupId, groupType } = JSON.parse(action.value);
  const userId       = body.user.id;
  const selectedUser = body.view.state.values.new_member_block?.new_member_input?.selected_user;

  if (!selectedUser || !isAdmin(userId)) return;

  try {
    const userInfo    = await client.users.info({ user: selectedUser });
    const displayName = userInfo.user?.real_name || selectedUser;

    const config = getConfig();
    const group  = config.groups[groupType]?.find(g => g.id === groupId);
    if (!group) return;

    if (!group.members) group.members = [];
    if (!group.members.find(m => m.id === selectedUser)) {
      group.members.push({ id: selectedUser, name: displayName });
    }

    await updateConfig(config);
    console.log(`⚙️ Admin ${userId} added ${selectedUser} to ${groupId}`);

    // Refresh the members modal
    const updatedGroup = getConfig().groups[groupType]?.find(g => g.id === groupId);
    const memberBlocks = updatedGroup.members?.length > 0
      ? updatedGroup.members.map(m => ({
          type: 'section',
          text: { type: 'mrkdwn', text: `<@${m.id}> (${m.name})` },
          accessory: {
            type: 'button',
            action_id: 'remove_member',
            text: { type: 'plain_text', text: 'Remove', emoji: true },
            style: 'danger',
            value: JSON.stringify({ groupId, groupType, memberId: m.id }),
          },
        }))
      : [{ type: 'section', text: { type: 'mrkdwn', text: '_No members yet_' } }];

    await client.views.update({
      view_id: body.view.id,
      view: {
        type: 'modal',
        callback_id: 'manage_members_modal',
        private_metadata: JSON.stringify({ groupId, groupType, adminUserId: userId }),
        title: { type: 'plain_text', text: updatedGroup.label.substring(0, 24) },
        close: { type: 'plain_text', text: 'Close' },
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
            elements: [{
              type: 'button',
              action_id: 'add_member_submit',
              text: { type: 'plain_text', text: 'Add member', emoji: true },
              value: JSON.stringify({ groupId, groupType }),
            }],
          },
          { type: 'divider' },
          { type: 'section', text: { type: 'mrkdwn', text: '*Current members:*' } },
          ...memberBlocks,
        ],
      },
    });

    await client.views.publish({ user_id: userId, view: buildHomeView(userId) });
  } catch (err) {
    console.error('Failed to add member:', err);
  }
});

// ─── REMOVE MEMBER ────────────────────────────────────────────────────────────
app.action('remove_member', async ({ ack, body, action, client }) => {
  await ack();
  const { groupId, groupType, memberId } = JSON.parse(action.value);
  const userId = body.user.id;

  if (!isAdmin(userId)) return;

  const config = getConfig();
  const group  = config.groups[groupType]?.find(g => g.id === groupId);
  if (!group) return;

  group.members = group.members?.filter(m => m.id !== memberId) || [];

  try {
    await updateConfig(config);
    console.log(`⚙️ Admin ${userId} removed ${memberId} from ${groupId}`);

    const memberBlocks = group.members?.length > 0
      ? group.members.map(m => ({
          type: 'section',
          text: { type: 'mrkdwn', text: `<@${m.id}> (${m.name})` },
          accessory: {
            type: 'button',
            action_id: 'remove_member',
            text: { type: 'plain_text', text: 'Remove', emoji: true },
            style: 'danger',
            value: JSON.stringify({ groupId, groupType, memberId: m.id }),
          },
        }))
      : [{ type: 'section', text: { type: 'mrkdwn', text: '_No members yet_' } }];

    await client.views.update({
      view_id: body.view.id,
      view: {
        type: 'modal',
        callback_id: 'manage_members_modal',
        private_metadata: JSON.stringify({ groupId, groupType, adminUserId: userId }),
        title: { type: 'plain_text', text: group.label.substring(0, 24) },
        close: { type: 'plain_text', text: 'Close' },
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
            elements: [{
              type: 'button',
              action_id: 'add_member_submit',
              text: { type: 'plain_text', text: 'Add member', emoji: true },
              value: JSON.stringify({ groupId, groupType }),
            }],
          },
          { type: 'divider' },
          { type: 'section', text: { type: 'mrkdwn', text: '*Current members:*' } },
          ...memberBlocks,
        ],
      },
    });

    await client.views.publish({ user_id: userId, view: buildHomeView(userId) });
  } catch (err) {
    console.error('Failed to remove member:', err);
  }
});

// ─── SLASH COMMAND ───────────────────────────────────────────────────────────
app.command('/safetyapprove', async ({ ack, body, client }) => {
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

// ─── HANDLE CANCEL BUTTON ────────────────────────────────────────────────────
app.action('cancel_submission', async ({ ack, body, client }) => {
  await ack();

  const reviewer = body.user.id;
  const metadata = body.message.metadata?.event_payload;

  if (!metadata) {
    await client.chat.postEphemeral({ channel: body.channel.id, user: reviewer, text: '⛔ Could not find submission data to cancel.' });
    return;
  }

  if (reviewer !== metadata.submitter_id) {
    await client.chat.postEphemeral({ channel: body.channel.id, user: reviewer, text: '⛔ Only the person who submitted this request can cancel it.' });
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
      blocks: [{
        type: 'section',
        text: { type: 'mrkdwn', text: `Are you sure you want to cancel the submission for *${metadata.project_name}*? This cannot be undone.` },
      }],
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
      try { await client.chat.delete({ channel: channel_id, ts }); } catch (err) { console.error(`Failed to delete channel message ${ts}:`, err); }
    }
  } else if (channel_ts) {
    try { await client.chat.delete({ channel: channel_id, ts: channel_ts }); } catch (err) { console.error('Failed to delete channel buttons message:', err); }
  }

  for (const { dmChannelId, messages } of dms) {
    if (messages) {
      for (const ts of messages) {
        try { await client.chat.delete({ channel: dmChannelId, ts }); } catch (err) { console.error(`Failed to delete DM message ${ts}:`, err); }
      }
    }
  }

  if (metadata.confirm_dm_channel && metadata.confirm_dm_ts) {
    try {
      await client.chat.update({
        channel: metadata.confirm_dm_channel,
        ts: metadata.confirm_dm_ts,
        text: `🚫 Your safety review request for *${project_name}* has been cancelled.`,
        blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `🚫 Your safety review request for *${project_name}* has been cancelled.` } }],
      });
    } catch (err) { console.error('Failed to update confirmation DM:', err); }
  }
});

// ─── OPEN APPROVAL COMMENT MODAL ─────────────────────────────────────────────
app.action(/^(approved|not_approved|drone_approved|drone_not_approved)$/, async ({ ack, body, action, client }) => {
  await ack();

  const actionId  = action.action_id;
  const channelId = body.channel.id;
  const messageTs = body.message.ts;
  const reviewer  = body.user.id;

  const authorizedUsers = new Set(getAllApproverIds());

  if (!authorizedUsers.has(reviewer)) {
    await client.chat.postEphemeral({ channel: channelId, user: reviewer, text: `⛔ You're not authorized to approve or reject safety asset submissions.` });
    return;
  }

  let metadata = body.message.metadata?.event_payload;
  if (!metadata) {
    try {
      const freshMsg = await client.conversations.history({ channel: body.channel.id, latest: body.message.ts, limit: 1, inclusive: true });
      metadata = freshMsg.messages?.[0]?.metadata?.event_payload;
    } catch (err) { console.error('Failed to fetch fresh metadata:', err); }
  }

  const titles = {
    approved:           { title: '✅ Approve',       label: 'Approving these assets. Add an optional comment:' },
    not_approved:       { title: '❌ Reject',         label: 'Rejecting these assets. Add an optional comment:' },
    drone_approved:     { title: '🚁 Drone Approve', label: 'Approving drone content. Add an optional comment:' },
    drone_not_approved: { title: '❌ Drone Reject',  label: 'Rejecting drone content. Add an optional comment:' },
  };

  const { title, label } = titles[actionId];

  await client.views.open({
    trigger_id: body.trigger_id,
    view: {
      type: 'modal',
      callback_id: 'approval_comment_submit',
      private_metadata: JSON.stringify({ action_id: actionId, channel_id: channelId, message_ts: messageTs, original_metadata: metadata }),
      title: { type: 'plain_text', text: title },
      submit: { type: 'plain_text', text: 'Confirm' },
      close: { type: 'plain_text', text: 'Cancel' },
      blocks: [{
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
      }],
    },
  });
});

// ─── HANDLE APPROVAL COMMENT MODAL SUBMISSION ────────────────────────────────
app.view('approval_comment_submit', async ({ ack, body, view, client }) => {
  await ack();

  const reviewer         = body.user.id;
  const comment          = view.state.values.comment_block?.comment_input?.value || null;
  const { action_id, channel_id, message_ts, original_metadata } = JSON.parse(view.private_metadata);

  const submitterId   = original_metadata?.submitter_id;
  const projectName   = original_metadata?.project_name || 'your project';
  const metaChannelId = original_metadata?.channel_id;
  const metaChannelTs = original_metadata?.channel_ts;
  const dms           = original_metadata?.dms || [];

  let statusText, dmText, blockId, statusKey;

  if (action_id === 'approved') {
    blockId = 'action_buttons'; statusKey = 'approval_status';
    statusText = `✅ *APPROVED* by <@${reviewer}>${comment ? `\n💬 _${comment}_` : ''}`;
    dmText = `✅ Your submission for *${projectName}* was *approved* by <@${reviewer}>.${comment ? `\n💬 _${comment}_` : ''}`;
  } else if (action_id === 'not_approved') {
    blockId = 'action_buttons'; statusKey = 'approval_status';
    statusText = `❌ *NOT APPROVED* by <@${reviewer}>${comment ? `\n💬 _${comment}_` : ''}`;
    dmText = `❌ Your submission for *${projectName}* was *not approved* by <@${reviewer}>. Please review.${comment ? `\n💬 _${comment}_` : ''}`;
  } else if (action_id === 'drone_approved') {
    blockId = 'drone_action_buttons'; statusKey = 'drone_approval_status';
    statusText = `🚁 *DRONE APPROVED* by <@${reviewer}>${comment ? `\n💬 _${comment}_` : ''}`;
    dmText = `🚁 Your submission for *${projectName}* received *drone approval* from <@${reviewer}>.${comment ? `\n💬 _${comment}_` : ''}`;
  } else {
    blockId = 'drone_action_buttons'; statusKey = 'drone_approval_status';
    statusText = `❌ *DRONE NOT APPROVED* by <@${reviewer}>${comment ? `\n💬 _${comment}_` : ''}`;
    dmText = `❌ Your submission for *${projectName}* was *rejected for drone content* by <@${reviewer}>. Please review.${comment ? `\n💬 _${comment}_` : ''}`;
  }

  let authoritativeDms = dms;
  let authoritativeMetadata = original_metadata;

  if (metaChannelId && metaChannelTs) {
    try {
      const channelMsg = await client.conversations.history({ channel: metaChannelId, latest: metaChannelTs, limit: 1, inclusive: true });
      if (channelMsg.messages?.[0]?.metadata?.event_payload) {
        authoritativeMetadata = channelMsg.messages[0].metadata.event_payload;
        authoritativeDms = authoritativeMetadata.dms || [];
      }
    } catch (err) { console.error('Failed to fetch authoritative metadata:', err); }
  }

  const updateMessage = async (channel, ts, existingBlocks) => {
    const updated = existingBlocks.filter(b => b.block_id !== blockId && b.block_id !== statusKey);
    updated.push({ type: 'section', block_id: statusKey, text: { type: 'mrkdwn', text: statusText } });
    const updatePayload = { channel, ts, blocks: updated, text: statusText };
    if (authoritativeMetadata) {
      updatePayload.metadata = { event_type: channel === metaChannelId ? 'safety_review' : 'safety_review_dm', event_payload: authoritativeMetadata };
    }
    await client.chat.update(updatePayload);
  };

  try {
    const clickedMsg = await client.conversations.history({ channel: channel_id, latest: message_ts, limit: 1, inclusive: true });
    if (clickedMsg.messages?.[0]) await updateMessage(channel_id, message_ts, clickedMsg.messages[0].blocks || []);
  } catch (err) { console.error('Failed to update clicked message:', err); }

  if (metaChannelId && metaChannelTs && channel_id !== metaChannelId) {
    try {
      const channelMsg = await client.conversations.history({ channel: metaChannelId, latest: metaChannelTs, limit: 1, inclusive: true });
      if (channelMsg.messages?.[0]) await updateMessage(metaChannelId, metaChannelTs, channelMsg.messages[0].blocks || []);
    } catch (err) { console.error('Failed to update channel message:', err); }
  }

  for (const { dmChannelId, ts } of authoritativeDms) {
    if (channel_id === dmChannelId && message_ts === ts) continue;
    try {
      const dmMsg = await client.conversations.history({ channel: dmChannelId, latest: ts, limit: 1, inclusive: true });
      if (dmMsg.messages?.[0]) await updateMessage(dmChannelId, ts, dmMsg.messages[0].blocks || []);
    } catch (err) { console.error(`Failed to update DM for ${dmChannelId}:`, err); }
  }

  if (submitterId) await client.chat.postMessage({ channel: submitterId, text: dmText });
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
  if (safetyGroups.length === 0 && !isDrone) errors.safety_contact_block = 'Please select at least one safety contact, or check Drone Content.';
  if (!assetLink && uploadedFiles.length === 0) errors.link_block = 'Please provide a link or upload at least one photo or video.';

  if (Object.keys(errors).length > 0) {
    await ack({ response_action: 'errors', errors });
    return;
  }

  const projectName = values.project_block.project_input.value;
  const deadline    = values.deadline_block.deadline_input.selected_date;
  const useCase     = values.use_case_block?.use_case_input?.value || null;

  try {
    const { neon } = require('@neondatabase/serverless');
    const sql = neon(process.env.DATABASE_URL);
    await sql`
      INSERT INTO submissions (submitter_id, project_name, deadline, safety_groups, is_drone, use_case, asset_link, uploaded_files, status)
      VALUES (${submitter}, ${projectName}, ${deadline}, ${JSON.stringify(safetyGroups)}, ${isDrone}, ${useCase}, ${assetLink}, ${JSON.stringify(uploadedFiles)}, 'pending')
    `;
    console.log(`✅ Submission saved: "${projectName}"`);
  } catch (err) {
    console.error('Database save failed:', err.message);
  }

  await ack();
  console.log(`📋 New submission: "${projectName}" from ${submitter}`);
});

// ─── MODAL BUILDER ────────────────────────────────────────────────────────────
function buildModal() {
  const config = getConfig();
  const safetyGroups = config.groups?.safety_contact || [];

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
        element: { type: 'plain_text_input', action_id: 'project_input', placeholder: { type: 'plain_text', text: 'e.g. Atlanta Medical Center #12345 — Atlanta, GA' } },
      },
      {
        type: 'input',
        block_id: 'deadline_block',
        label: { type: 'plain_text', text: '2. Response Deadline' },
        element: { type: 'datepicker', action_id: 'deadline_input', placeholder: { type: 'plain_text', text: 'Select a date' } },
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
          options: safetyGroups.map(g => ({
            text: { type: 'plain_text', text: g.label },
            value: g.id,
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
          options: [{ text: { type: 'mrkdwn', text: '🚁  Yes, this was captured with a drone' }, value: 'drone' }],
        },
      },
      {
        type: 'input',
        block_id: 'use_case_block',
        label: { type: 'plain_text', text: '5. Use Case' },
        optional: true,
        element: { type: 'plain_text_input', action_id: 'use_case_input', placeholder: { type: 'plain_text', text: 'Describe how these assets will be used...' }, multiline: true },
      },
      {
        type: 'input',
        block_id: 'link_block',
        label: { type: 'plain_text', text: '6. Link to Photos / Video' },
        optional: true,
        element: { type: 'plain_text_input', action_id: 'link_input', placeholder: { type: 'plain_text', text: 'https://...' } },
      },
      {
        type: 'input',
        block_id: 'file_block',
        label: { type: 'plain_text', text: '7. Upload Photos / Video' },
        optional: true,
        element: { type: 'file_input', action_id: 'file_input', filetypes: ['jpg', 'jpeg', 'png', 'gif', 'mp4', 'mov', 'pdf'], max_files: 10 },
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
        { type: 'button', action_id: 'approved',     text: { type: 'plain_text', text: '✅ Approve', emoji: true } },
        { type: 'button', action_id: 'not_approved', text: { type: 'plain_text', text: '❌ Reject',  emoji: true } },
      ],
    },
  ];
  if (isDrone) {
    blocks.push({
      type: 'actions',
      block_id: 'drone_action_buttons',
      elements: [
        { type: 'button', action_id: 'drone_approved',     text: { type: 'plain_text', text: '🚁 Drone Approve', emoji: true } },
        { type: 'button', action_id: 'drone_not_approved', text: { type: 'plain_text', text: '❌ Drone Reject',  emoji: true } },
      ],
    });
  }
  return blocks;
}

// ─── EXPORT ───────────────────────────────────────────────────────────────────
module.exports = receiver.app;
