const { neon } = require('@neondatabase/serverless');

module.exports = async (req, res) => {
  if (req.headers['x-internal-secret'] !== process.env.INTERNAL_SECRET) {
    return res.status(401).send('Unauthorized');
  }

  const sql = neon(process.env.DATABASE_URL);

  await sql`
    CREATE TABLE IF NOT EXISTS submissions (
      id SERIAL PRIMARY KEY,
      submitter_id TEXT NOT NULL,
      project_name TEXT NOT NULL,
      deadline TEXT,
      safety_groups JSONB,
      is_drone BOOLEAN DEFAULT FALSE,
      use_case TEXT,
      asset_link TEXT,
      uploaded_files JSONB,
      status TEXT DEFAULT 'pending',
      created_at TIMESTAMP DEFAULT NOW()
    )
  `;

  res.status(200).send('Database setup complete');
};