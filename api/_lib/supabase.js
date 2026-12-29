// Where this app's Supabase project lives. One copy for every server-side file.
// The URL is public (the browser bundle ships it too); the service key is not.
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://cyojbvijcfbyprrlunyn.supabase.co';

module.exports = { SUPABASE_URL };
