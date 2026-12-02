const { Pool } = require('@neondatabase/serverless');
const { WebClient } = require('@slack/web-api');

module.exports = async (req, res) => {
  // Validate internal secret
  if (req.body?.secret !== process.env.INTERNAL_SECRET) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { viewId, userId } = req.body;
  const client = new WebClient(process.env.SLACK_BOT_TOKEN);

  res.status(200).json({ ok: true }); // Respond immediately

  try {
    console.log('update-admin-panel: starting DB work for', userId);
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });

    const { rows: adminCheck } = await pool.query(
      'SELECT m.id FROM contact_group_members m JOIN contact_groups g ON g.id = m.group_id WHERE g.type = $1 AND m.slack_user_id = $2 LIMIT 1',
      ['admin', userId]
    );

    if (adminCheck.length === 0) {
      await pool.end();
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

    const { rows: groups } = await pool.query(`
      SELECT g.id, g.label, g.type, COUNT(m.id)::int as member_count
      FROM contact_groups g
      LEFT JOIN contact_group_members m ON m.group_id = g.id
      GROUP BY g.id
      ORDER BY g.type, g.label
    `);
    await pool.end();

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

    console.log('update-admin-panel: views.update complete');
  } catch (err) {
    console.error('update-admin-panel error:', err);
  }
};
