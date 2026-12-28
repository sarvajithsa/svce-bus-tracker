import { createClient } from '@supabase/supabase-js';

const supabaseUrl = 'https://ohphxefutuzzzujchffi.supabase.co';
const supabaseKey = 'sb_publishable_Gsio_k-4TewAz57lzuTb1w_r4tpas7d';

export const supabase = createClient(supabaseUrl, supabaseKey);
