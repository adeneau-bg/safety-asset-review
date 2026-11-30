const config = require('../config.json');
const { neon } = require('@neondatabase/serverless');
const { WebClient } = require('@slack/web-api');

module.exports = async (req, res) => {
  const sql = neon(process.env.DATABASE_URL);
  const client = new WebClient(process.env.SLACK_BOT_TOKEN);
  const channelId = process.env.SAFETY_REVIEW_CHANNEL;

  // Quick count check first — exits immediately if nothing to do
  const countCheck = await sql`
    SELECT COUNT(*) as count FROM submissions WHERE status = 'pending'
  `;

  if (parseInt(countCheck[0].count) === 0) {
    return res.status(200).send('No pending submissions');
  }

  // Only fetch full submissions if there are some pending
  const submissions = await sql`
    SELECT * FROM submissions WHERE status = 'pending' ORDER BY created_at ASC
  `;

  for (const sub of submissions) {
    try {
      const submitter     = sub.submitter_id;
      const projectName   = sub.project_name;
      const deadline      = sub.deadline;
      const safetyGroups  = sub.safety_groups || [];
      const isDrone       = sub.is_drone;
      const useCase       = sub.use_case;
      const assetLink     = sub.asset_link;
      const uploadedFiles = sub.uploaded_files || [];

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
          { type: 'header', text: { type: 'plain_text', text: '📋 Safety Review Request', emoji: true } },
          { type: 'section', block_id: 'project_info', text: { type: 'mrkdwn', text: `*Project:* ${projectName}` } },
          {
            type: 'section',
            fields: [
              { type: 'mrkdwn', text: `*Submitted by:*\n<@${submitter}>` },
              { type: 'mrkdwn', text: `*Response Deadline:*\n${formatDate(deadline)}` },
            ],
          },
          ...(useCase ? [{ type: 'section', text: { type: 'mrkdwn', text: `*Use Case:* ${useCase}` } }] : []),
          { type: 'section', text: { type: 'mrkdwn', text: `*Safety Contacts:*` } },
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
          ...(isDrone ? [{ type: 'section', text: { type: 'mrkdwn', text: `*Drone* 🚁` } }] : []),
        ];
      };

      const fileLinks = () => {
        if (!uploadedFiles || uploadedFiles.length === 0) return null;
        let photoCount = 0;
        let videoCount = 0;
        return uploadedFiles.map(f => {
          const isVideo = f.mimetype?.startsWith('video/');
          if (isVideo) { videoCount++; return `<${f.permalink}|Video ${videoCount}>`; }
          else { photoCount++; return `<${f.permalink}|Photo ${photoCount}>`; }
        }).join('  ');
      };

      const buildButtonBlocks = (isDrone) => {
        const blocks = [
          { type: 'divider' },
          {
            type: 'actions',
            block_id: 'action_buttons',
            elements: [
              { type: 'button', action_id: 'approved', text: { type: 'plain_text', text: '✅ Approve', emoji: true } },
              { type: 'button', action_id: 'not_approved', text: { type: 'plain_text', text: '❌ Reject', emoji: true } },
            ],
          },
        ];
        if (isDrone) {
          blocks.push({
            type: 'actions',
            block_id: 'drone_action_buttons',
            elements: [
              { type: 'button', action_id: 'drone_approved', text: { type: 'plain_text', text: '🚁 Drone Approve', emoji: true } },
              { type: 'button', action_id: 'drone_not_approved', text: { type: 'plain_text', text: '❌ Drone Reject', emoji: true } },
            ],
          });
        }
        return blocks;
      };

      const hasMedia = (uploadedFiles && uploadedFiles.length > 0) || !!assetLink;
      const channelMessages = [];

      // Post to channel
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

        if (uploadedFiles && uploadedFiles.length > 0) {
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
        blocks: hasMedia ? buildButtonBlocks(isDrone) : [...headerAndDetailBlocks(), ...buildButtonBlocks(isDrone)],
      });
      channelMessages.push(channelButtonsMsg.ts);
      const channelTs = channelButtonsMsg.ts;

      // Collect user IDs to DM
      const userIdsToDM = new Set();
      for (const o of safetyGroups) {
        const contact = config.safetyContacts[parseInt(o.value)];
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

      // Send DMs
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

            if (uploadedFiles && uploadedFiles.length > 0) {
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

      // Send submitter confirmation DM
      const confirmMsg = await client.chat.postMessage({
        channel: submitter,
        text: `✅ Your safety review request has been submitted!`,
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

      // Update all messages with full metadata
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
        blocks: hasMedia ? buildButtonBlocks(isDrone) : [...headerAndDetailBlocks(), ...buildButtonBlocks(isDrone)],
        text: hasMedia ? 'Awaiting approval...' : '📋 Safety Review Request',
        metadata: { event_type: 'safety_review', event_payload: fullPayload },
      });

      for (const { dmChannelId, ts } of dmRecords) {
        try {
          await client.chat.update({
            channel: dmChannelId,
            ts,
            blocks: hasMedia ? buildButtonBlocks(isDrone) : [...headerAndDetailBlocks(), ...buildButtonBlocks(isDrone)],
            text: 'Awaiting your approval...',
            metadata: { event_type: 'safety_review_dm', event_payload: fullPayload },
          });
        } catch (err) {
          console.error(`Failed to update DM metadata for ${dmChannelId}:`, err);
        }
      }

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
        metadata: { event_type: 'safety_review_cancel', event_payload: fullPayload },
      });

      // Mark as processed in database
      await sql`UPDATE submissions SET status = 'processed' WHERE id = ${sub.id}`;
      console.log(`✅ Processed submission: "${projectName}"`);

    } catch (err) {
      console.error(`Failed to process submission ${sub.id}:`, err);
      await sql`UPDATE submissions SET status = 'error' WHERE id = ${sub.id}`;
    }
  }

  res.status(200).send(`Processed ${submissions.length} submissions`);
};