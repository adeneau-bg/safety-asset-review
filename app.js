require('dotenv').config();
const config = require('./config.json');
const { App } = require('@slack/bolt');

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_TOKEN,
  signingSecret: process.env.SLACK_SIGNING_SECRET,
  socketMode: true,
});

// ─── POST THE TRIGGER BUTTON TO A CHANNEL ───────────────────────────────────
// Call this once to post the button. Run: node post-trigger.js
// (see post-trigger.js)

// ─── OPEN MODAL WHEN BUTTON IS CLICKED ──────────────────────────────────────
app.action('open_safety_modal', async ({ body, ack, client }) => {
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

  // Extract field values
  const projectName     = values.project_block.project_input.value;
  const deadline        = values.deadline_block.deadline_input.selected_date;
  const safetyGroups = values.safety_contact_block?.safety_contact_input?.selected_options || [];
  const isDrone         = values.drone_block.drone_input.selected_options?.length > 0;
  const assetLink       = values.link_block.link_input.value;
  const fileInfo        = values.file_block.file_input?.files?.[0];

  // Build safety contact tags string
  const safetyTags = safetyGroups.map(o => o.value).join(' ');
  const dronTag = isDrone ? ' <!subteam^droneapproval>' : '';
  const allTags = (safetyTags + dronTag).trim();

  // Build the approval message
  const approvalBlocks = buildApprovalMessage({
    submitter,
    projectName,
    deadline,
    safetyTags: allTags,
    isDrone,
    assetLink,
    fileInfo,
  });

  // Post to safety review channel
  const posted = await client.chat.postMessage({
    channel: process.env.SAFETY_REVIEW_CHANNEL,
    text: `New safety asset review request from <@${submitter}>`,
    blocks: approvalBlocks,
    metadata: {
      event_type: 'safety_review',
      event_payload: { submitter_id: submitter },
    },
  });

  // DM the submitter a confirmation
  await client.chat.postMessage({
    channel: submitter,
    text: `✅ Your safety review request has been submitted! You'll be notified here when it's reviewed.`,
  });
});

// ─── HANDLE APPROVAL BUTTONS ─────────────────────────────────────────────────
app.action(/^(approved|not_approved|drone_approved)$/, async ({ ack, body, action, client }) => {
  await ack();

  const reviewer = body.user.id;
  const originalBlocks = body.message.blocks;
  const submitterId = body.message.metadata?.event_payload?.submitter_id;

  // Find project name from the message blocks for the notification
  const projectBlock = originalBlocks.find(b => b.block_id === 'project_info');
  const projectText = projectBlock?.text?.text || 'your project';

  let statusText, emoji, dmText;
  if (action.action_id === 'approved') {
    emoji = '🚧';
    statusText = `${emoji} *APPROVED* by <@${reviewer}>`;
    dmText = `🚧 Your safety asset submission for *${projectText}* was *approved* by <@${reviewer}>.`;
  } else if (action.action_id === 'not_approved') {
    emoji = '🚫';
    statusText = `${emoji} *NOT APPROVED* by <@${reviewer}>`;
    dmText = `🚫 Your safety asset submission for *${projectText}* was *not approved* by <@${reviewer}>. Please review and resubmit.`;
  } else if (action.action_id === 'drone_approved') {
    emoji = '🎯';
    statusText = `${emoji} *DRONE APPROVED* by <@${reviewer}>`;
    dmText = `🎯 Your safety asset submission for *${projectText}* received *drone approval* from <@${reviewer}>.`;
  }

  // Update the original message — replace buttons with status
  const updatedBlocks = originalBlocks.filter(b => b.block_id !== 'action_buttons');
  updatedBlocks.push({
    type: 'section',
    block_id: 'approval_status',
    text: { type: 'mrkdwn', text: statusText },
  });

  await client.chat.update({
    channel: body.channel.id,
    ts: body.message.ts,
    blocks: updatedBlocks,
    text: statusText,
    metadata: body.message.metadata,
  });

  // DM the original submitter
  if (submitterId) {
    await client.chat.postMessage({
      channel: submitterId,
      text: dmText,
    });
  }
});

// ─── MODAL BUILDER ────────────────────────────────────────────────────────────
function buildModal() {
  return {
    type: 'modal',
    callback_id: 'safety_review_submit',
    title: { type: 'plain_text', text: 'Safety Asset Review' },
    submit: { type: 'plain_text', text: 'Submit' },
    close: { type: 'plain_text', text: 'Cancel' },
    blocks: [
      // 1. Project (manual text for now — Salesforce coming later)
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
      // 2. Response Deadline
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
      // 3. Safety Contacts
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
          options: config.safetyContacts.map(c => ({
            text: { type: 'plain_text', text: c.label },
            value: `<!subteam^${c.tag}>`,
          })),
        },
      },
      // 4. Drone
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
      // 5. Link to assets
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
      // 6. File upload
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

// ─── APPROVAL MESSAGE BUILDER ────────────────────────────────────────────────
function buildApprovalMessage({ submitter, projectName, deadline, safetyTags, isDrone, assetLink, fileInfo }) {
  const blocks = [
    {
      type: 'header',
      block_id: 'header',
      text: { type: 'plain_text', text: '📋 Safety Asset Review Request', emoji: true },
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
        { type: 'mrkdwn', text: `*Response Deadline:*\n${deadline}` },
      ],
    },
    {
      type: 'section',
      text: { type: 'mrkdwn', text: `*Safety Contacts:*\n${safetyTags || '_None selected_'}` },
    },
  ];

  if (isDrone) {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: `🚁 *Drone content* — requires drone approval <!subteam^droneapproval>` },
    });
  }

  if (assetLink) {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: `*Asset Link:*\n<${assetLink}|View assets>` },
    });
  }

  if (fileInfo) {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: `*Uploaded file:* ${fileInfo.name || 'File attached'}` },
    });
  }

  blocks.push({ type: 'divider' });

  // Approval buttons
  blocks.push({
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
    ],
  });

  return blocks;
}

// ─── START ────────────────────────────────────────────────────────────────────
(async () => {
  await app.start();
  console.log('⚡ Safety Asset Review bot is running');
})();
