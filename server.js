require('dotenv').config(); 
const express = require('express');
const path = require('path');
const cron = require('node-cron');
const nodemailer = require('nodemailer');
const twilio = require('twilio');
const multer = require('multer');
const supabase = require('./config/supabase'); // Import your Supabase connection
const { GoogleGenerativeAI } = require('@google/generative-ai');

// --- Gemini Setup ---
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || '');

// --- Multer Setup (Memory Storage for Supabase) ---
const storage = multer.memoryStorage();
const uploadAvatar = multer({ 
    storage, 
    limits: { fileSize: 5 * 1024 * 1024 }, // 5MB limit
    fileFilter: (req, file, cb) => {
        if (!file.mimetype.startsWith('image/')) {
            return cb(new Error('Only images are allowed'));
        }
        cb(null, true);
    }
});


// --- Helper: Data Sanitization ---
const toTitleCase = (str) => {
    if (!str) return '';
    return str.toLocaleLowerCase().replace(/(^|\s)\S/g, l => l.toUpperCase());
};

const sanitizePhone = (str) => {
    if (!str) return '';
    const digits = str.replace(/[^0-9]/g, '');
    // Take last 10 digits to handle cases where user includes country code (e.g. 91 or +91)
    return digits.length > 10 ? digits.slice(-10) : digits;
};

// --- Helper: Parse Time String to Minutes ---
const parseTimeStr = (tStr) => {
    if (!tStr) return 0;
    const match = tStr.match(/(\d+):(\d+)\s*(AM|PM)/i);
    if (!match) return 0;
    let [_, h, m, ampm] = match;
    h = parseInt(h); m = parseInt(m);
    if (ampm.toUpperCase() === 'PM' && h < 12) h += 12;
    if (ampm.toUpperCase() === 'AM' && h === 12) h = 0;
    return h * 60 + m;
};

const sortAppointmentsByTime = (appointments) => {
    if (!appointments) return [];
    return appointments.sort((a, b) => {
        const timeA = parseTimeStr(a.appointment_time);
        const timeB = parseTimeStr(b.appointment_time);
        if (timeA === timeB) {
            return new Date(a.created_at || 0) - new Date(b.created_at || 0);
        }
        return timeA - timeB;
    });
};

// --- GLOBAL: DATE FORMATTING ---
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const formatDate = (date) => {
    let dd = date.getDate();
    if (dd < 10) dd = '0' + dd;
    return `${MONTH_NAMES[date.getMonth()]} ${dd}, ${date.getFullYear()}`;
};
const getTodayString = () => formatDate(new Date());

// --- Meta WhatsApp Cloud API Client ---
async function sendWhatsAppReminder(toPhone, aptDetails, options = {}) {
    if (!process.env.META_WA_ACCESS_TOKEN || !process.env.META_WA_PHONE_NUMBER_ID) {
        console.log('Meta credentials missing (META_WA_ACCESS_TOKEN or META_WA_PHONE_NUMBER_ID).');
        return { ok: false, error: 'Missing credentials' };
    }
    
    // Normalize: strip spaces/dashes and ensure country code
    let phone = (toPhone || '').toString().replace(/[^0-9]/g, '');
    if (phone.length === 10) phone = '91' + phone; // Default to India (91) if 10 digits

    const templateName = options.templateName || process.env.META_WA_TEMPLATE_NAME || "appointment_confirmation";
    const languageCode = options.languageCode || process.env.META_WA_TEMPLATE_LANGUAGE || "en";

    try {
        const useHeader = (options.useHeaderImage ?? (process.env.META_WA_TEMPLATE_USE_IMAGE_HEADER === 'true'));
        const components = [];

        if (useHeader) {
            components.push({
                type: "header",
                parameters: [
                    {
                        type: "image",
                        image: {
                            link: options.headerImageUrl || process.env.META_WA_HEADER_IMAGE_URL || "https://images.unsplash.com/photo-1538108149393-fbbd81895907?q=80&w=1000&auto=format&fit=crop"
                        }
                    }
                ]
            });
        }

        components.push({
            type: "body",
            parameters: [
                { type: "text", text: aptDetails.patient_name || "Patient" },
                { type: "text", text: aptDetails.date || "TBD" },
                { type: "text", text: aptDetails.doctor_name || "Doctor" },
                { type: "text", text: aptDetails.department || "General" },
                { type: "text", text: (aptDetails.tokenNumber || "N/A").toString() }
            ]
        });

        const url = `https://graph.facebook.com/v19.0/${process.env.META_WA_PHONE_NUMBER_ID}/messages`;
        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${process.env.META_WA_ACCESS_TOKEN}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                messaging_product: "whatsapp",
                to: phone,
                type: "template",
                template: {
                    name: templateName,
                    language: {
                        code: languageCode
                    },
                    components: components
                }
            })
        });

        const data = await response.json();
        
        if (!response.ok) {
            if (response.status === 401) {
                console.error(`[Meta WhatsApp] CRITICAL: Authentication Failed (401). Your META_WA_ACCESS_TOKEN has likely expired. Please update it in the .env file.`);
            } else if (response.status === 400 && data.error?.code === 100) {
                console.error(`[Meta WhatsApp] Phone Number Error: The number ${phone} is likely not a registered WhatsApp number or has an incorrect country code.`);
            } else {
                console.error(`[Meta WhatsApp] API Error for ${phone}:`, JSON.stringify(data, null, 2));
            }
            return { ok: false, status: response.status, data };
        }

        console.log(`[Meta WhatsApp] Template sent to ${phone} successfully.`);
        return { ok: true, data };
    } catch (err) {
        console.error(`[Meta WhatsApp] Request failed for ${phone}:`, err.message);
        return { ok: false, error: err.message };
    }
}

// --- HELPER: LOG ADMIN ACTIONS (Consolidated at line 700) ---


// --- GLOBAL STATE ---
let isMaintenanceMode = false;

const app = express();

// --- MAINTENANCE MIDDLEWARE ---
const maintenanceMiddleware = (req, res, next) => {
    // Allow admin API routes and admin-related pages to bypass maintenance mode
    if (isMaintenanceMode && !req.path.startsWith('/api/admin') && !req.path.includes('admin')) {
        return res.status(503).json({
            success: false,
            maintenance: true,
            message: "DocSlot is currently undergoing scheduled maintenance. Please check back soon!"
        });
    }
    next();
};

const transporter = nodemailer.createTransport({
    service: 'gmail',
    tls: {
        rejectUnauthorized: false
    },
    auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS
    }
});
const PORT = process.env.PORT || 3000;

// --- SMART QUEUE: In-Memory Tracking ---
const activeConsultations = {}; // { appointmentId: startTime }

// Middleware to parse incoming JSON data from your HTML forms
app.use(express.json());

app.use(maintenanceMiddleware);

// Serve static files from the "public" directory
app.use(express.static(path.join(__dirname, 'public')));

// --- CONFIG ROUTE ---
app.get('/api/config', (req, res) => {
    res.json({
        supabaseUrl: process.env.SUPABASE_URL,
        supabaseAnonKey: process.env.SUPABASE_KEY
    });
});

// =====================================================
// --- DOCTOR INTELLIGENCE ROUTES ---
// =====================================================

// 1. ANALYTICS: Fetch trends for the dashboard charts
app.get('/api/doctor/analytics', async (req, res) => {
    const { doctorName } = req.query;
    if (!doctorName) return res.status(400).json({ success: false, error: "Doctor name required" });
    const name = doctorName.replace(/^Dr\.?\s*/i, '').trim();

    try {
        const { data: apts, error } = await supabase
            .from('appointments')
            .select('appointment_date, status, created_at')
            .ilike('doctor_name', `%${name}%`)
            .order('created_at', { ascending: true });

        if (error) throw error;
        const volumeTrend = {};
        const statusDist = { 'Completed': 0, 'Confirmed': 0, 'Cancelled': 0, 'In Progress': 0 };
        apts.forEach(a => {
            const date = a.appointment_date;
            volumeTrend[date] = (volumeTrend[date] || 0) + 1;
            if (statusDist.hasOwnProperty(a.status)) statusDist[a.status]++;
        });
        res.json({ success: true, trend: volumeTrend, distribution: statusDist, total: apts.length });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// 2. TIMELINE: Fetch unified history for a patient
app.get('/api/doctor/patient-timeline/:patientId', async (req, res) => {
    const { patientId } = req.params;
    const { family_member_id } = req.query; // NEW: Support family view
    try {
        let aptQuery = supabase.from('appointments').select('*').eq('patient_id', patientId);
        let recQuery = supabase.from('medical_records').select('*').eq('patient_id', patientId);
        
        if (family_member_id) {
            aptQuery = aptQuery.eq('family_member_id', family_member_id);
            recQuery = recQuery.eq('family_member_id', family_member_id);
        }

        const [ { data: apts }, { data: rx }, { data: records } ] = await Promise.all([
            aptQuery.order('created_at', { ascending: false }),
            supabase.from('prescriptions').select('*').eq('patient_id', patientId).order('created_at', { ascending: false }),
            recQuery.order('uploaded_at', { ascending: false })
        ]);
        const timeline = [];
        (apts || []).forEach(a => timeline.push({ type: 'Appointment', date: a.appointment_date, title: a.purpose || 'Consultation', status: a.status, raw: a }));
        (rx || []).forEach(r => timeline.push({ type: 'Prescription', date: new Date(r.created_at).toLocaleDateString(), title: `Rx by ${r.doctor_name}`, notes: r.notes, raw: r }));
        (records || []).forEach(rec => timeline.push({ type: 'Medical Record', date: new Date(rec.uploaded_at).toLocaleDateString(), title: rec.file_name, category: rec.category, raw: rec }));
        timeline.sort((a, b) => new Date(b.date) - new Date(a.date));
        res.json({ success: true, data: timeline });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// 3. AI INSIGHTS: Simulated clinical brief generator
app.get('/api/doctor/patient-insights/:patientId', async (req, res) => {
    const { patientId } = req.params;
    try {
        const [ { data: profile }, { data: rx }, { data: records } ] = await Promise.all([
            supabase.from('patient_profiles').select('*').eq('id', patientId).maybeSingle(),
            supabase.from('prescriptions').select('*, prescription_medicines(*)').eq('patient_id', patientId).order('created_at', { ascending: false }).limit(2),
            supabase.from('medical_records').select('*').eq('patient_id', patientId).order('uploaded_at', { ascending: false }).limit(2)
        ]);
        let brief = `Patient ${profile?.full_name || ''} (${profile?.age || 'N/A'}yo). `;
        if (rx && rx.length > 0) {
            const lastRx = rx[0];
            const meds = lastRx.prescription_medicines.map(m => m.medicine_name).join(', ');
            brief += `Last prescribed ${meds} on ${new Date(lastRx.created_at).toLocaleDateString()}. `;
        } else { brief += `No recent prescriptions found. `; }
        if (records && records.length > 0) brief += `Recent records include ${records.map(r => r.category).join(' & ')}. `;
        let recommendations = ["Regular follow-up recommended."];
        if (records?.some(r => r.category === 'Lab Report')) recommendations.push("Review recent lab metrics for trends.");
        if (rx?.length > 1) recommendations.push("Verify patient compliance with chronic medication.");
        res.json({ success: true, brief: brief, recommendations: recommendations, sentiment: (rx?.length > 0) ? "Managed" : "New Patient" });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});



// --- DATABASE TEST ROUTE ---
app.get('/api/test-db', async (req, res) => {
    try {
        // This attempts to fetch data from a table named 'forts'
        // If you don't have this table yet, change 'forts' to an existing table, 
        // or just read the error message to confirm the connection works!
        const { data, error } = await supabase
            .from('forts')
            .select('*')
            .limit(1);
            
        if (error) {
            // If the table doesn't exist, it will throw an error, 
            // but that still proves Supabase is communicating!
            return res.status(400).json({ status: "Connected, but query failed", error: error.message });
        }
        
        res.json({ status: "Supabase connected successfully!", data: data });
    } catch (err) {
        res.status(500).json({ status: "Server error", message: err.message });
    }
});

// --- AUTH ROUTE: SIGN UP ---
app.post('/api/signup', async (req, res) => {
    let { email, password, profileData } = req.body;
    
    // Sanitize profile name/phone if present
    if (profileData) {
        if (profileData.full_name) profileData.full_name = toTitleCase(profileData.full_name);
        if (profileData.phone_number) profileData.phone_number = sanitizePhone(profileData.phone_number);
    }
    try {
        // Step 1: Create user in standard Supabase Auth
        const { data: authData, error: authError } = await supabase.auth.signUp({
            email,
            password,
        });

        if (authError) throw authError;

        if (authData.user) {
            const tableName = 
                profileData.role === 'doctor' ? 'doctor_profiles' : 
                profileData.role === 'admin' ? 'admin_profiles' : 
                'patient_profiles';

            // Push extra fields perfectly matching the user's Supabase profiles table
            const { error: profileError } = await supabase
                .from(tableName)
                .upsert([
                    { id: authData.user.id, ...profileData }
                ]);

            if (profileError) throw profileError;
        }

        res.json({ 
            success: true, 
            message: "Account created successfully!",
            session: authData.session,
            profile: profileData
        });
    } catch (err) {
        console.error("/// SIGNUP ERROR ///");
        console.error(err.message);
        res.status(400).json({ success: false, error: err.message });
    }
});

// --- AUTH ROUTE: SIGN IN ---
app.post('/api/signin', async (req, res) => {
    const { email, password } = req.body;
    try {
        const { data, error } = await supabase.auth.signInWithPassword({
            email,
            password,
        });

        if (error) throw error;
        
        // Fetch profile concurrently from both tables to improve performance
        const [ { data: patientProfile }, { data: doctorProfile }, { data: adminProfile } ] = await Promise.all([
            supabase.from('patient_profiles').select('*').eq('id', data.session.user.id).maybeSingle(),
            supabase.from('doctor_profiles').select('*').eq('id', data.session.user.id).maybeSingle(),
            supabase.from('admin_profiles').select('*').eq('id', data.session.user.id).maybeSingle()
        ]);
        
        const profile = patientProfile || doctorProfile || adminProfile;
        
        res.json({ success: true, message: "Signed in successfully!", session: data.session, profile });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// --- AUTH ROUTE: GOOGLE OAUTH ---
app.get('/api/auth/google', async (req, res) => {
    try {
        const { data, error } = await supabase.auth.signInWithOAuth({
            provider: 'google',
            options: {
                redirectTo: `http://localhost:${PORT}/index.html`
            }
        });

        if (error) throw error;
        
        if (data.url) {
            res.redirect(data.url);
        } else {
            res.status(400).json({ success: false, error: "Failed to generate Google Auth URL" });
        }
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});


// --- AUTH ROUTE: RESET PASSWORD (MOVED TO API/FORGOT-PASSWORD) ---

// --- PROFILE ENTRY ROUTES ---
app.get('/api/profile/:id', async (req, res) => {
    try {
        const [ { data: patientProfile }, { data: doctorProfile }, { data: adminProfile } ] = await Promise.all([
            supabase.from('patient_profiles').select('*').eq('id', req.params.id).maybeSingle(),
            supabase.from('doctor_profiles').select('*').eq('id', req.params.id).maybeSingle(),
            supabase.from('admin_profiles').select('*').eq('id', req.params.id).maybeSingle()
        ]);
        
        const profile = patientProfile || doctorProfile || adminProfile;
        
        if (profile) {
            res.json({ success: true, profile });
        } else {
            res.json({ success: false, message: "Profile not found" });
        }
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

app.get('/api/specialties', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('specialties')
            .select('*')
            .eq('is_active', true)
            .order('name');
        if (error) throw error;
        res.json({ success: true, specialties: data });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/doctors', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('doctor_profiles')
            .select('*');
        
        if (error) throw error;
        res.json({ success: true, data });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

app.post('/api/complete-profile', async (req, res) => {
    let { 
        id, full_name, email, role, phone_number, gender, specialty,
        state_medical_council, registration_number, year_of_registration,
        clinic_name, clinic_address, pin_code, dob, blood_group
    } = req.body;
    
    // Sanitize
    full_name = toTitleCase(full_name);
    phone_number = sanitizePhone(phone_number);

    if (phone_number.length !== 10) {
        return res.status(400).json({ success: false, error: "Phone number must be exactly 10 digits." });
    }
    try {
        const tableName = 
            role === 'doctor' ? 'doctor_profiles' : 
            role === 'admin' ? 'admin_profiles' : 
            'patient_profiles';

        let profileData = { id, full_name, email, role, phone_number, dob, blood_group };
        if (role === 'doctor') {
            profileData = {
                ...profileData,
                gender,
                specialty,
                state_medical_council,
                registration_number,
                year_of_registration,
                clinic_name,
                clinic_address,
                pin_code
            };
        }

        console.log(`[Profile] Completing profile for ${role}: ${email} (ID: ${id})`);
        
        const { data, error } = await supabase
            .from(tableName)
            .upsert([profileData]);

        if (error) {
            console.error("[Profile] Supabase Upsert Error:", error);
            throw error;
        }
        
        console.log(`[Profile] Successfully saved ${role} profile.`);
        res.json({ success: true, message: "Profile completed!" });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// --- ADMIN: SYSTEM ANALYTICS ---
app.get('/api/admin/stats', async (req, res) => {
    try {
        const today = new Date().toISOString().split('T')[0];
        const [patients, doctors, appointments, todayPatients, pendingDocs] = await Promise.all([
            supabase.from('patient_profiles').select('id', { count: 'exact', head: true }),
            supabase.from('doctor_profiles').select('id', { count: 'exact', head: true }).eq('is_verified', true),
            supabase.from('appointments').select('id', { count: 'exact', head: true }),
            supabase.from('patient_profiles').select('id', { count: 'exact', head: true }).gte('created_at', today),
            supabase.from('doctor_profiles').select('id', { count: 'exact', head: true }).or('is_verified.eq.false,is_verified.is.null')
        ]);

        const fixedBookingFeePerAppointment = 10; // Example: $10 per appointment
        const totalRevenue = (appointments.count || 0) * fixedBookingFeePerAppointment;

        res.json({
            success: true,
            stats: { 
                patients: patients.count, 
                doctors: doctors.count, 
                appointments: appointments.count, 
                totalRevenue: totalRevenue,
                todaySignups: todayPatients.count,
                pendingVerifications: pendingDocs.count
            }
        });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// --- ADMIN AUTH: MAGIC LINK ---
app.post('/api/admin/auth/magic-link', async (req, res) => {
    const { email } = req.body;
    try {
        const { data: admin, error: adminErr } = await supabase
            .from('admin_profiles')
            .select('*')
            .eq('email', email)
            .maybeSingle();
        
        if (adminErr || !admin) {
            return res.status(404).json({ success: false, error: "Access Denied: Email not registered as Admin." });
        }

        const token = Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
        const expiresAt = new Date(Date.now() + 15 * 60 * 1000);

        const { error: linkErr } = await supabase
            .from('admin_magic_links')
            .insert([{ email, token, expires_at: expiresAt }]);
        
        if (linkErr) throw linkErr;

        const magicLink = `http://${req.get('host')}/admin-dashboard.html?token=${token}`;
        await transporter.sendMail({
            from: '"DocSlot Security" <security@docslot.com>',
            to: email,
            subject: 'DocSlot Admin Magic Link',
            html: `<p>Click <a href="${magicLink}">here</a> to login to your dashboard. Link expires in 15 mins.</p>`
        });
        res.json({ success: true, message: "Magic link sent!" });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// --- ADMIN: TEAM MANAGEMENT (OWNER ONLY) ---

app.get('/api/admin/auth/verify', async (req, res) => {
    const { token } = req.query;
    try {
        const { data: link, error: linkErr } = await supabase
            .from('admin_magic_links')
            .select('*')
            .eq('token', token)
            .gt('expires_at', new Date().toISOString())
            .maybeSingle();
        
        if (linkErr || !link) return res.status(401).json({ success: false, error: "Invalid/Expired link." });

        const { data: admin, error: adminErr } = await supabase
            .from('admin_profiles')
            .select('*')
            .eq('email', link.email)
            .maybeSingle();
        
        if (adminErr || !admin) throw new Error("Admin not found.");

        // Mark as verified on first login
        if (!admin.is_verified) {
            await supabase.from('admin_profiles').update({ is_verified: true }).eq('id', admin.id);
            admin.is_verified = true;
        }

        await supabase.from('admin_magic_links').delete().eq('token', token);
        res.json({ success: true, admin });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// --- ADMIN: SEND SYSTEM ALERT ---
app.post('/api/admin/send-alert', async (req, res) => {
    const { message } = req.body;
    if (!message) return res.status(400).json({ success: false, error: "Message is required." });

    try {
        const { error: dbError } = await supabase.from('system_alerts').insert([{ message }]);
        if (dbError) throw dbError;

        res.json({ success: true, message: "Alert successfully published to user Message centers via Database." });
    } catch (err) { 
        res.status(500).json({ success: false, error: err.message }); 
    }
});

// --- PUBLIC: FETCH SYSTEM ALERTS ---
app.get('/api/system-alerts', async (req, res) => {
    try {
        const { data, error } = await supabase.from('system_alerts').select('*').order('created_at', { ascending: false });
        if (error) throw error;
        res.json({ success: true, alerts: data || [] });
    } catch (err) { 
        res.status(500).json({ success: false, error: err.message }); 
    }
});

// --- ADMIN: MASTER APPOINTMENT DIRECTORY ---
app.get('/api/admin/all-appointments', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('appointments')
            .select('*')
            .order('created_at', { ascending: false });
        if (error) throw error;
        res.json({ success: true, appointments: data || [] });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// --- ADMIN: DOCTOR VERIFICATION TOGGLE ---
app.patch('/api/admin/doctors/:id/verify', async (req, res) => {
    const { verified } = req.body;
    try {
        const { data, error } = await supabase
            .from('doctor_profiles')
            .update({ is_verified: verified })
            .eq('id', req.params.id)
            .select()
            .single();
        if (error) throw error;
        
        // Log Audit
        logAudit(req.headers['x-admin-email'] || 'Admin', 'VERIFY_DOCTOR', `Doctor ID: ${req.params.id}`, { verified });

        res.json({ success: true, message: `Doctor ${data.full_name} verification status: ${verified ? 'Verified' : 'Unverified'}.` });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// --- ADMIN: SYSTEM ANALYTICS DATA ---
app.get('/api/admin/analytics', async (req, res) => {
    try {
        const [p, d, a] = await Promise.all([
            supabase.from('patient_profiles').select('created_at'),
            supabase.from('doctor_profiles').select('created_at'),
            supabase.from('appointments').select('status, appointment_date')
        ]);
        res.json({
            success: true,
            data: { patients: p.data || [], doctors: d.data || [], appointments: a.data || [] }
        });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// --- PATIENT: SUBMIT REVIEW WITH AI ANALYSIS ---
app.post('/api/reviews', async (req, res) => {
    const { patient_id, rating, comment, doctor_name } = req.body;
    try {
        let tags = [];
        if (comment && comment.length > 5 && process.env.GEMINI_API_KEY) {
            try {
                const model = genAI.getGenerativeModel({ model: "gemini-1.5-flash-latest" });
                const prompt = `Analyze this doctor review: "${comment}". 
                Extract 1-2 short positive tags like "Kind", "Fast", "Thorough". 
                Return ONLY tags separated by commas. If negative, return "Needs Improvement".`;
                
                const result = await model.generateContent(prompt);
                const text = result.response.text();
                tags = text.split(',').map(t => t.trim().replace(/[^a-zA-Z ]/g, ""));
            } catch (aiErr) { console.error("AI Tag Generation Failed:", aiErr); }
        }

        const { data, error } = await supabase
            .from('reviews')
            .insert([{ 
                patient_id, 
                rating, 
                comment, 
                doctor_name,
                tags,
                is_hidden: false
            }])
            .select()
            .single();
        
        if (error) throw error;
        res.json({ success: true, data });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// --- ADMIN: REVIEW MODERATION ---
app.get('/api/admin/reviews', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('reviews')
            .select('*, patient_profiles(full_name)')
            .order('created_at', { ascending: false });
        if (error) throw error;
        res.json({ success: true, reviews: data });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.patch('/api/admin/reviews/:id/status', async (req, res) => {
    const { is_hidden } = req.body;
    try {
        const { error } = await supabase
            .from('reviews')
            .update({ is_hidden })
            .eq('id', req.params.id);
        if (error) throw error;

        // Log Audit
        logAudit(req.headers['x-admin-email'] || 'Admin', 'UPDATE_REVIEW_STATUS', `Review ID: ${req.params.id}`, { is_hidden });

        res.json({ success: true, message: `Review ${is_hidden ? 'hidden' : 'visible'}.` });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.delete('/api/admin/reviews/:id', async (req, res) => {
    try {
        const { error } = await supabase
            .from('reviews')
            .delete()
            .eq('id', req.params.id);
        if (error) throw error;
        
        // Log the action
        const adminEmail = req.headers['x-admin-email'] || 'System Admin';
        logAudit(adminEmail, 'DELETE_REVIEW', `Review ID: ${req.params.id}`, { status: 'Success' });

        res.json({ success: true, message: "Feedback removed." });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// --- HELPER: LOG ADMIN ACTION ---
async function logAudit(admin_email, action, target, details = {}) {
    try {
        await supabase.from('audit_logs').insert([{
            admin_email,
            action,
            target,
            details
        }]);
    } catch (e) { console.error("Audit Logging Failed:", e); }
}

// --- ADMIN: FETCH AUDIT LOGS ---
app.get('/api/admin/audit-logs', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('audit_logs')
            .select('*')
            .order('created_at', { ascending: false })
            .limit(100);
        if (error) throw error;
        res.json({ success: true, logs: data });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// --- ADMIN: FETCH ALL USERS ---
app.get('/api/admin/users', async (req, res) => {
    try {
        const [patients, doctors] = await Promise.all([
            supabase.from('patient_profiles').select('*'),
            supabase.from('doctor_profiles').select('*')
        ]);

        const allUsers = [
            ...(patients.data || []).map(u => ({ ...u, role: 'patient' })),
            ...(doctors.data || []).map(u => ({ ...u, role: 'doctor' }))
        ];

        res.json({ success: true, users: allUsers });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// --- ADMIN: RECENT ACTIVITY ---
app.get('/api/admin/recent-appointments', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('appointments')
            .select('*')
            .order('created_at', { ascending: false })
            .limit(10);
        
        if (error) throw error;
        res.json({ success: true, appointments: data });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// --- ADMIN: UPDATE USER PROFILE ---
app.patch('/api/admin/users/:id', async (req, res) => {
    const userId = req.params.id;
    let updatedFields = req.body;

    // Sanitize common fields if present
    if (updatedFields.full_name) updatedFields.full_name = toTitleCase(updatedFields.full_name);
    if (updatedFields.phone_number) updatedFields.phone_number = sanitizePhone(updatedFields.phone_number);

    // Ensure phone number is 10 digits if provided
    if (updatedFields.phone_number && updatedFields.phone_number.length !== 10) {
        return res.status(400).json({ success: false, error: "Phone number must be exactly 10 digits." });
    }

    try {
        // First, determine the user's current role and table
        const [patientProfile, doctorProfile, adminProfile] = await Promise.all([
            supabase.from('patient_profiles').select('role').eq('id', userId).maybeSingle(),
            supabase.from('doctor_profiles').select('role').eq('id', userId).maybeSingle(),
            supabase.from('admin_profiles').select('role').eq('id', userId).maybeSingle()
        ]);

        let tableName = null;
        if (patientProfile) tableName = 'patient_profiles';
        else if (doctorProfile) tableName = 'doctor_profiles';
        else if (adminProfile) tableName = 'admin_profiles';

        if (!tableName) {
            return res.status(404).json({ success: false, error: "User profile not found for update." });
        }

        // Update the profile in the determined table
        const { data, error } = await supabase
            .from(tableName)
            .update(updatedFields)
            .eq('id', userId)
            .select()
            .single();

        if (error) throw error;
        
        // Log Audit
        logAudit(req.headers['x-admin-email'] || 'Admin', 'UPDATE_USER', userId, { fields: Object.keys(updatedFields) });
        res.json({ success: true, message: `User ${userId} profile updated successfully.`, profile: data });
    } catch (err) {
        console.error("[Admin] Update user error:", err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// --- ADMIN: DELETE USER ---
app.delete('/api/admin/users/:id', async (req, res) => {
    const userId = req.params.id;
    try {
        // First, determine the user's role to delete from the correct profile table
        const [patientProfile, doctorProfile, adminProfile] = await Promise.all([
            supabase.from('patient_profiles').select('id').eq('id', userId).maybeSingle(),
            supabase.from('doctor_profiles').select('id').eq('id', userId).maybeSingle(),
            supabase.from('admin_profiles').select('id').eq('id', userId).maybeSingle()
        ]);

        let tableName = null;
        if (patientProfile) tableName = 'patient_profiles';
        else if (doctorProfile) tableName = 'doctor_profiles';
        else if (adminProfile) tableName = 'admin_profiles';

        if (tableName) {
            await supabase.from(tableName).delete().eq('id', userId);
        }

        // Then, delete the user from Supabase Auth
        const { error: authError } = await supabase.auth.admin.deleteUser(userId);
        if (authError) throw authError;

        // Log the deletion
        // Log Audit
        logAudit(req.headers['x-admin-email'] || 'Admin', 'DELETE_USER', userId, { table: tableName });

        res.json({ success: true, message: `User ${userId} deleted successfully.` });
    } catch (err) {
        console.error("[Admin] Delete user error:", err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// --- ADMIN: FETCH AUDIT LOGS ---
app.get('/api/admin/audit-logs', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('admin_audit_logs')
            .select('*')
            .order('created_at', { ascending: false })
            .limit(100);
        if (error) throw error;
        res.json({ success: true, logs: data });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// --- ADMIN: SETTINGS MANAGEMENT ---
app.get('/api/admin/settings', async (req, res) => {
    try {
        const { data, error } = await supabase.from('settings').select('*');
        if (error) throw error;
        const settingsObj = {};
        data.forEach(s => settingsObj[s.key] = s.value);
        res.json({ success: true, settings: settingsObj });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.post('/api/admin/settings', async (req, res) => {
    const { settings } = req.body; 
    try {
        const upserts = Object.entries(settings).map(([key, value]) => ({ key, value }));
        const { error } = await supabase.from('settings').upsert(upserts, { onConflict: 'key' });
        if (error) throw error;
        // Log Audit
        logAudit(req.headers['x-admin-email'] || 'Admin', 'UPDATE_SETTINGS', 'System Settings', { status: 'Updated' });
        res.json({ success: true, message: "Settings updated successfully." });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// --- ADMIN: SPECIALTY MANAGEMENT ---
app.get('/api/admin/specialties', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('specialties')
            .select('*')
            .order('name');
        if (error) throw error;
        res.json({ success: true, specialties: data });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.post('/api/admin/specialties', async (req, res) => {
    const { name, icon } = req.body;
    try {
        const { data, error } = await supabase
            .from('specialties')
            .insert([{ name, icon, is_active: true }])
            .select()
            .single();
        if (error) throw error;
        // Log Audit
        logAudit(req.headers['x-admin-email'] || 'Admin', 'ADD_SPECIALTY', name, { id: data.id });
        res.json({ success: true, specialty: data });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.delete('/api/admin/specialties/:id', async (req, res) => {
    try {
        const { error } = await supabase.from('specialties').delete().eq('id', req.params.id);
        if (error) throw error;
        // Log Audit
        logAudit(req.headers['x-admin-email'] || 'Admin', 'DELETE_SPECIALTY', req.params.id, { status: 'Deleted' });
        res.json({ success: true, message: "Specialty deleted successfully." });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.patch('/api/admin/specialties/:id/toggle', async (req, res) => {
    const { is_active } = req.body;
    try {
        const { error } = await supabase
            .from('specialties')
            .update({ is_active })
            .eq('id', req.params.id);
        if (error) throw error;
        res.json({ success: true, message: `Specialty ${is_active ? 'enabled' : 'disabled'}.` });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// --- ADMIN: EXPORT APPOINTMENTS TO CSV ---
app.get('/api/admin/export-appointments', async (req, res) => {
    try {
        const { data, error } = await supabase.from('appointments').select('*');
        if (error) throw error;

        const csvRows = ['ID,Patient,Doctor,Date,Time,Status'];
        data.forEach(a => {
            csvRows.push([a.id, a.patient_name, a.doctor_name, a.appointment_date, a.appointment_time, a.status].map(v => `"${v}"`).join(','));
        });

        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename=appointments_export.csv');
        res.send(csvRows.join('\n'));
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// --- ADMIN: MAINTENANCE MODE TOGGLE ---
app.post('/api/admin/maintenance', async (req, res) => {
    const { enable } = req.body;
    isMaintenanceMode = enable;
    // Log Audit
    logAudit(req.headers['x-admin-email'] || 'Admin', 'TOGGLE_MAINTENANCE', 'System Settings', { enabled: enable });
    res.json({ success: true, message: `Maintenance mode ${enable ? 'enabled' : 'disabled'}.` });
});

// --- PUBLIC: CONTACT FORM SUBMISSION ---
app.post('/api/contact', async (req, res) => {
    const { name, email, subject, message } = req.body;
    try {
        const { data, error } = await supabase
            .from('contact_messages')
            .insert([{ name, email, subject, message }])
            .select()
            .single();
        if (error) throw error;
        res.json({ success: true, message: "Message sent successfully!" });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// --- ADMIN: VIEW & MANAGE CONTACT MESSAGES ---
app.get('/api/admin/messages', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('contact_messages')
            .select('*')
            .order('created_at', { ascending: false });
        if (error) throw error;
        res.json({ success: true, messages: data });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.delete('/api/admin/messages/:id', async (req, res) => {
    try {
        const { error } = await supabase.from('contact_messages').delete().eq('id', req.params.id);
        if (error) throw error;
        // Log Audit
        logAudit(req.headers['x-admin-email'] || 'Admin', 'DELETE_MESSAGE', req.params.id, { status: 'Deleted' });
        res.json({ success: true, message: "Message deleted successfully." });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// --- PUBLIC: NEWSLETTER SUBSCRIPTION ---
app.post('/api/subscribe', async (req, res) => {
    const { email } = req.body;
    try {
        const { error } = await supabase
            .from('newsletter_subscribers')
            .insert([{ email }]);
        
        if (error && error.code === '23505') { // Unique violation error code
            return res.json({ success: true, message: "You are already subscribed to our newsletter!" });
        }
        if (error) throw error;
        res.json({ success: true, message: "Thank you for subscribing!" });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// --- ADMIN: VIEW & MANAGE NEWSLETTER SUBSCRIBERS ---
app.get('/api/admin/subscribers', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('newsletter_subscribers')
            .select('*')
            .order('created_at', { ascending: false });
        if (error) throw error;
        res.json({ success: true, subscribers: data });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

app.delete('/api/admin/subscribers/:id', async (req, res) => {
    try {
        const { error } = await supabase.from('newsletter_subscribers').delete().eq('id', req.params.id);
        if (error) throw error;
        // Log Audit
        logAudit(req.headers['x-admin-email'] || 'Admin', 'REMOVE_SUBSCRIBER', req.params.id, { status: 'Removed' });
        res.json({ success: true, message: "Subscriber removed from list." });
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// --- ADMIN: SYSTEM HEALTH CHECK ---
app.get('/api/admin/health', async (req, res) => {
    const health = {
        database: 'Checking...',
        email_server: 'Checking...',
        whatsapp_api: !!(process.env.META_WA_ACCESS_TOKEN && process.env.META_WA_PHONE_NUMBER_ID),
        gemini_ai: !!process.env.GEMINI_API_KEY,
        server_time: new Date().toISOString()
    };

    try {
        // Simple query to verify DB connection
        const { error } = await supabase.from('patient_profiles').select('id').limit(1);
        health.database = error ? `Warning: ${error.message}` : 'Operational';
    } catch (e) { health.database = 'Connection Failed'; }

    try {
        // Verify NodeMailer configuration
        await transporter.verify();
        health.email_server = 'Operational';
    } catch (e) { health.email_server = 'Authentication Error'; }

    res.json({ success: true, health });
});

// --- PROFILE: UPLOAD AVATAR WITH AI VERIFICATION ---
app.post('/api/profile/upload-avatar', uploadAvatar.single('avatar'), async (req, res) => {
    if (!req.file) return res.status(400).json({ success: false, error: 'No image uploaded' });
    const { userId, role } = req.body;
    if (!userId || !role) return res.status(400).json({ success: false, error: 'User ID and role are required' });

    try {
        console.log(`[Avatar] Received upload for ${userId}. Sending to Gemini for Human Face Verification...`);
        // 1. AI Verification
        if (!process.env.GEMINI_API_KEY) {
            throw new Error("Server configuration error: Gemini API key missing!");
        }
        const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });
        const imagePart = {
            inlineData: {
                data: req.file.buffer.toString("base64"),
                mimeType: req.file.mimetype
            }
        };
        const prompt = "Analyze this image. Does it clearly contain a real human face? Reply with EXACTLY the word YES or NO. No other text.";
        
        const aiResult = await model.generateContent([prompt, imagePart]);
        const responseText = aiResult.response.text().trim().toUpperCase();
        
        console.log(`[Avatar] Gemini Verification Result: ${responseText}`);
        
        if (!responseText.includes("YES")) {
            return res.status(400).json({ 
                success: false, 
                error: "AI Verification Failed: The image must clearly contain a real human face. Cartoon avatars or non-human objects are strictly rejected for profile integrity." 
            });
        }

        // 2. Upload to Supabase Storage
        const fileExt = req.file.originalname.split('.').pop();
        const fileName = `${userId}-${Date.now()}.${fileExt}`;
        const { data: uploadData, error: uploadError } = await supabase.storage
            .from('avatars')
            .upload(fileName, req.file.buffer, {
                contentType: req.file.mimetype,
                upsert: true
            });

        if (uploadError) throw uploadError;

        // 3. Get Public URL
        const { data: { publicUrl } } = supabase.storage.from('avatars').getPublicUrl(fileName);

        // 4. Update Profile Table
        const tableName = 
            role === 'doctor' ? 'doctor_profiles' : 
            role === 'admin' ? 'admin_profiles' : 
            'patient_profiles';

        const { error: dbError } = await supabase
            .from(tableName)
            .update({ avatar_url: publicUrl })
            .eq('id', userId);

        if (dbError) throw dbError;

        console.log(`[Avatar] Successfully verified and uploaded for ${userId}. URL: ${publicUrl}`);
        res.json({ success: true, avatarUrl: publicUrl, message: "Avatar updated and verified by AI!" });

    } catch (err) {
        console.error("[Avatar Upload Error]", err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// --- HELPER: GET NEXT AVAILABLE 15-MIN SLOT ---
async function getNextAvailableSlot(doctorName, date) {
    console.log(`[Slots] Calculating next slot for ${doctorName} on ${date}`);
    try {
        // 1. Get Doctor's working hours & breaks
        const { data: doc, error: docError } = await supabase
            .from('doctor_profiles')
            .select('start_time, end_time, breaks')
            .ilike('full_name', `%${doctorName.replace(/^Dr\.?\s*/i, '').trim()}%`)
            .maybeSingle();

        if (docError) {
            console.error("[Slots] DB Error fetching doctor:", docError.message);
        }

        if (!doc) {
            console.warn(`[Slots] Doctor profile not found for "${doctorName}". Falling back to 10 AM.`);
            return "10:00 AM"; // Safer fallback or could return Error
        }

        // 2. Clean up time strings (handle HH:mm:ss or HH:mm)
        const start = doc.start_time || '09:00:00';
        const end = doc.end_time || '17:00:00';
        
        // Defensive check: ensure breaks is an array
        const breaksArray = Array.isArray(doc.breaks) ? doc.breaks : [];
        const breakList = new Set(breaksArray.map(b => (b || "").toString().toUpperCase()));

        console.log(`[Slots] Doctor ${doctorName} shift: ${start} - ${end}`);

        // 3. Get existing appointments for that doctor/date
        const normalizedName = doctorName.replace(/^Dr\.?\s*/i, '').trim();
        const { data: existingApts, error: aptErr } = await supabase
            .from('appointments')
            .select('appointment_time')
            .ilike('doctor_name', `%${normalizedName}%`)
            .eq('appointment_date', date)
            .neq('status', 'Cancelled');

        if (aptErr) console.error("[Slots] DB Error fetching appointments:", aptErr.message);

        const bookedTimes = new Set((existingApts || []).map(a => (a.appointment_time || "").toString().toUpperCase()));

        // 4. Generate 15-min slots
        let [sH, sM] = start.split(':').map(val => parseInt(val) || 0);
        let [eH, eM] = end.split(':').map(val => parseInt(val) || 0);
        
        let current = new Date(2000, 0, 1, sH, sM, 0);
        let endTime = new Date(2000, 0, 1, eH, eM, 0);
        
        if (isNaN(current.getTime()) || isNaN(endTime.getTime())) {
            console.error(`[Slots] Invalid time values: start=${start}, end=${end}`);
            return "10:00 AM"; // Fallback to safe time
        }

        if (endTime <= current) {
            endTime.setDate(endTime.getDate() + 1); // handle overnight shifts
        }

        let iterations = 0;
        const MAX_ITERATIONS = 200; // Safety limit to prevent freeze
        
        const now = new Date();
        const queryDateObj = new Date(date);
        const isToday = queryDateObj.toDateString() === now.toDateString();
        const isPastDate = queryDateObj < new Date(now.toDateString());

        while (current < endTime && iterations < MAX_ITERATIONS) {
            iterations++;
            const timeStr = current.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true }).toUpperCase();
            
            let isPastSlot = false;
            if (isPastDate) {
                isPastSlot = true;
            } else if (isToday) {
                const slotDateTime = new Date(queryDateObj);
                slotDateTime.setHours(current.getHours(), current.getMinutes(), 0, 0);
                if (slotDateTime < now) {
                    isPastSlot = true;
                }
            }
            
            // SKIP if it's already booked OR if it's a break slot OR if it's in the past
            if (!isPastSlot && !bookedTimes.has(timeStr) && !breakList.has(timeStr)) {
                console.log(`[Slots] Assigned: ${timeStr}`);
                return timeStr; 
            }
            current.setMinutes(current.getMinutes() + 15);
        }

        if (iterations >= MAX_ITERATIONS) {
            console.error(`[Slots] MAX_ITERATIONS hit for ${doctorName} on ${date}. Possible corrupt shift data.`);
            return "Full";
        }

        return "Full"; 
    } catch (e) {
        console.error("[Slots] Crash during calculation:", e.stack || e.message);
        return "Error";
    }
}

// --- NEW: GET ALL AVAILABLE SLOTS ---
app.get('/api/doctor/available-slots', async (req, res) => {
    let { doctor_name, date } = req.query;
    if (!doctor_name || !date) return res.status(400).json({ success: false, error: "Doctor name and date required" });
    
    console.log(`[Slots] Fetching all slots for ${doctor_name} on ${date}`);
    try {
        const normalizedName = doctor_name.replace(/^Dr\.?\s*/i, '').trim();
        
        // 1. Get Doctor's working hours & breaks
        const { data: doc, error: docError } = await supabase
            .from('doctor_profiles')
            .select('start_time, end_time, breaks')
            .ilike('full_name', `%${normalizedName}%`)
            .maybeSingle();

        if (docError) throw docError;
        if (!doc) return res.status(404).json({ success: false, error: "Doctor not found" });

        const start = doc.start_time || '09:00:00';
        const end = doc.end_time || '17:00:00';
        const breaksArray = Array.isArray(doc.breaks) ? doc.breaks : [];
        const breakList = new Set(breaksArray.map(b => (b || "").toString().toUpperCase()));

        // 2. Get existing appointments (Confirmed OR Pending within 5 mins)
        const fiveMinsAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
        const { data: existingApts, error: aptErr } = await supabase
            .from('appointments')
            .select('appointment_time, status, created_at')
            .ilike('doctor_name', `%${normalizedName}%`)
            .eq('appointment_date', date)
            .neq('status', 'Cancelled');

        if (aptErr) throw aptErr;
        
        const bookedTimes = new Set();
        const now = new Date();
        (existingApts || []).forEach(a => {
            const isConfirmed = a.status === 'Confirmed' || a.status === 'In Progress' || a.status === 'Completed';
            const createdAt = new Date(a.created_at);
            const isPendingValid = a.status === 'Pending' && (now - createdAt) < (5 * 60 * 1000);
            
            if (isConfirmed || isPendingValid) {
                bookedTimes.add((a.appointment_time || "").toString().toUpperCase());
            }
        });

        // 3. Generate all slots
        let [sH, sM] = start.split(':').map(val => parseInt(val) || 0);
        let [eH, eM] = end.split(':').map(val => parseInt(val) || 0);
        
        let current = new Date(2000, 0, 1, sH, sM, 0);
        let endTime = new Date(2000, 0, 1, eH, eM, 0);
        
        if (endTime <= current) endTime.setDate(endTime.getDate() + 1);

        const nowReal = new Date();
        const queryDateObj = new Date(date);
        const isToday = queryDateObj.toDateString() === nowReal.toDateString();
        const isPastDate = queryDateObj < new Date(nowReal.toDateString());

        const slots = [];
        let iterations = 0;
        while (current < endTime && iterations < 200) {
            iterations++;
            const timeStr = current.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true }).toUpperCase();
            
            let isPastSlot = false;
            if (isPastDate) {
                isPastSlot = true;
            } else if (isToday) {
                const slotDateTime = new Date(queryDateObj);
                slotDateTime.setHours(current.getHours(), current.getMinutes(), 0, 0);
                if (slotDateTime < nowReal) {
                    isPastSlot = true;
                }
            }

            slots.push({
                time: timeStr,
                available: !isPastSlot && !bookedTimes.has(timeStr) && !breakList.has(timeStr),
                isBreak: breakList.has(timeStr),
                isPast: isPastSlot
            });
            
            current.setMinutes(current.getMinutes() + 15);
        }

        res.json({ success: true, slots });
    } catch (err) {
        console.error("[Slots] Error fetching available slots:", err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// --- NEW: LOCK SLOT ---
app.post('/api/slots/lock', async (req, res) => {
    const { doctor_name, appointment_date, appointment_time, patient_id } = req.body;
    if (!doctor_name || !appointment_date || !appointment_time || !patient_id) {
        return res.status(400).json({ success: false, error: "Missing required fields" });
    }

    try {
        const normalizedName = doctor_name.replace(/^Dr\.?\s*/i, '').trim();
        console.log(`[Slots] Locking slot ${appointment_time} for ${normalizedName} on ${appointment_date} by ${patient_id}`);
        
        // 1. Check if already booked/locked
        const { data: existing } = await supabase
            .from('appointments')
            .select('id, status, created_at, patient_id')
            .ilike('doctor_name', `%${normalizedName}%`)
            .eq('appointment_date', appointment_date)
            .eq('appointment_time', appointment_time.toUpperCase())
            .neq('status', 'Cancelled');
        
        const isUnavailable = (existing || []).some(a => {
            const isConfirmed = a.status === 'Confirmed' || a.status === 'In Progress' || a.status === 'Completed';
            const createdAt = new Date(a.created_at);
            const isPendingValid = a.status === 'Pending' && (new Date() - createdAt) < (5 * 60 * 1000);
            
            // NEW: If it's the SAME patient's own pending lock, don't block them
            if (a.patient_id === patient_id && a.status === 'Pending') return false;

            return isConfirmed || isPendingValid;
        });

        if (isUnavailable) {
            return res.status(400).json({ success: false, error: "Slot is no longer available" });
        }

        // 2. Remove any previous locks for this patient on this date/doctor (to allow switching slots)
        await supabase
            .from('appointments')
            .delete()
            .eq('patient_id', patient_id)
            .eq('status', 'Pending');

        // 3. Create new lock
        const { data, error } = await supabase
            .from('appointments')
            .insert([{
                patient_id,
                doctor_name: normalizedName, // Store normalized name
                appointment_date,
                appointment_time: appointment_time.toUpperCase(),
                status: 'Pending',
                patient_name: 'Pending Selection', // Placeholder
                patient_phone: '0000000000' // Placeholder
            }])
            .select()
            .single();

        if (error) throw error;
        res.json({ success: true, lockId: data.id });
    } catch (err) {
        console.error("[Slots] Locking failed:", err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// --- NEW: UNLOCK SLOT ---
app.post('/api/slots/unlock', async (req, res) => {
    const { patient_id } = req.body;
    try {
        const { error } = await supabase
            .from('appointments')
            .delete()
            .eq('patient_id', patient_id)
            .eq('status', 'Pending');
        
        if (error) throw error;
        
        // Log Audit
        logAudit(req.headers['x-admin-email'] || 'Admin', 'SYSTEM_ALERT_SENT', 'Global Broadcast', { message: message.substring(0, 50) + '...' });

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// --- CRON: CLEANUP EXPIRED LOCKS ---
cron.schedule('*/5 * * * *', async () => {
    console.log('[Cron] Cleaning up expired slot locks...');
    const fiveMinsAgo = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    try {
        const { error, count } = await supabase
            .from('appointments')
            .delete()
            .eq('status', 'Pending')
            .lt('created_at', fiveMinsAgo);
        
        if (error) throw error;
        console.log(`[Cron] Deleted ${count || 0} expired locks.`);
    } catch (err) {
        console.error('[Cron] Cleanup failed:', err.message);
    }
});

// --- APPOINTMENTS ROUTE: CREATE ---
app.post('/api/appointments', async (req, res) => {
    let { patient_id, patient_name, patient_age, patient_phone, department, doctor_name, appointment_date, appointment_time, purpose } = req.body;
    
    // Normalize & Sanitize inputs
    patient_name = toTitleCase(patient_name);
    patient_phone = sanitizePhone(patient_phone);
    patient_age = (patient_age || "").toString().replace(/[^0-9]/g, '');
    
    if (patient_phone.length !== 10) {
        return res.status(400).json({ success: false, error: "Patient phone number must be exactly 10 digits." });
    }
    doctor_name = (doctor_name || "").trim();
    appointment_date = (appointment_date || "").trim();

    if (!doctor_name || doctor_name === "Select Doctor" || doctor_name === "Select another doctor") {
        return res.status(400).json({ success: false, error: "A valid doctor selection is required." });
    }

    try {
        // --- NEW: Check for existing lock and update instead of insert if it's the same patient ---
        const normalizedDocName = doctor_name.replace(/^Dr\.?\s*/i, '').trim();
        
        const { data: existingLock } = await supabase
            .from('appointments')
            .select('id')
            .eq('patient_id', patient_id)
            .eq('status', 'Pending')
            .maybeSingle();

        let result;
        if (existingLock) {
            console.log(`[Booking] Converting lock ${existingLock.id} to Confirmed appointment.`);
            const { data, error } = await supabase
                .from('appointments')
                .update({
                    patient_name, patient_age, patient_phone, department, doctor_name: normalizedDocName, appointment_date, purpose,
                    appointment_time: appointment_time.toUpperCase(),
                    status: 'Confirmed'
                })
                .eq('id', existingLock.id)
                .select()
                .single();
            if (error) throw error;
            result = data;
        } else {
            // Check if slot is already taken by someone else
            const assignedTime = appointment_time || await getNextAvailableSlot(doctor_name, appointment_date);
            if (assignedTime === "Full" || assignedTime === "Error") {
                return res.status(400).json({ success: false, error: "Slot unavailable." });
            }

            const { data, error } = await supabase
                .from('appointments')
                .insert([{
                    patient_id, patient_name, patient_age, patient_phone, department, doctor_name: normalizedDocName, appointment_date, purpose,
                    appointment_time: assignedTime.toUpperCase(),
                    status: 'Confirmed'
                }])
                .select()
                .single();
            if (error) throw error;
            result = data;
        }

        const newApt = result;
        const assignedTime = newApt.appointment_time;

        // Calculate Token Number by finding this appointment's specific position in the queue
        const { data: queueData, error: queueError } = await supabase
            .from('appointments')
            .select('id, appointment_time, created_at')
            .eq('doctor_name', doctor_name)
            .eq('appointment_date', appointment_date)
            .neq('status', 'Cancelled');

        if (queueError) throw queueError;
        sortAppointmentsByTime(queueData);
        const tokenNumber = queueData.findIndex(a => a.id === newApt.id) + 1;

        // --- Send Booking Confirmation (fire-and-forget, non-blocking) ---
        // Uses patient_phone from the appointment form directly
        if (patient_phone) {
            sendWhatsAppReminder(patient_phone, {
                patient_name: patient_name,
                date: appointment_date,
                doctor_name: doctor_name,
                department: department,
                tokenNumber: tokenNumber
            }).then(waRes => {
                if (!waRes.ok) {
                    console.error(`[Booking WhatsApp] Failed for ${patient_phone}:`, waRes.error || JSON.stringify(waRes.data || waRes, null, 2));
                }
            }).catch(waErr => {
                console.error(`[Booking WhatsApp] Crash for ${patient_phone}:`, waErr.message);
            });
        }

        // Email confirmation (uses email from patient profile)
        if (patient_id) {
            supabase.from('patient_profiles').select('email').eq('id', patient_id).maybeSingle()
                .then(({ data: profileData }) => {
                    if (profileData && profileData.email) {
                        transporter.sendMail({
                            from: '"DocSlot Bookings" <' + process.env.EMAIL_USER + '>',
                            to: profileData.email,
                            subject: 'Appointment Confirmed - Token #' + tokenNumber,
                            text: 'Hello ' + patient_name + ',\n\nYour appointment has been confirmed!\n\n'
                                + 'Date: ' + appointment_date + '\n'
                                + 'Doctor: ' + doctor_name + '\n'
                                + 'Department: ' + department + '\n'
                                + 'Token Number: #' + tokenNumber + '\n\n'
                                + 'Please arrive 10 minutes early.\n\nRegards,\nDocSlot Team'
                        }).catch(() => {});
                    }
                }).catch(() => {});
        }

        res.json({ 
            success: true, 
            message: "Appointment saved successfully!", 
            tokenNumber: tokenNumber,
            assignedTime: assignedTime // Return time to UI
        });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// --- NEW: RESCHEDULE APPOINTMENT ---
app.put('/api/appointments/:id/reschedule', async (req, res) => {
    const { id } = req.params;
    const { appointment_date, appointment_time, purpose, doctor_name } = req.body;

    if (!appointment_date || !appointment_time) {
        return res.status(400).json({ success: false, error: "Date and time are required for rescheduling." });
    }

    try {
        // Update the appointment
        const { data, error } = await supabase
            .from('appointments')
            .update({ 
                appointment_date, 
                appointment_time: appointment_time.toUpperCase(), 
                purpose: purpose || 'Rescheduled Consultation',
                status: 'Rescheduled'
            })
            .eq('id', id)
            .select()
            .single();

        if (error) throw error;
        
        // Calculate new token number
        const newApt = data;
        const normalizedDocName = doctor_name ? doctor_name.replace(/^Dr\.?\s*/i, '').trim() : newApt.doctor_name;

        const { data: queueData, error: queueError } = await supabase
            .from('appointments')
            .select('id, appointment_time, created_at')
            .eq('doctor_name', normalizedDocName)
            .eq('appointment_date', appointment_date)
            .neq('status', 'Cancelled');

        let tokenNumber = 0;
        if (!queueError && queueData) {
            sortAppointmentsByTime(queueData);
            tokenNumber = queueData.findIndex(a => a.id === newApt.id) + 1;
        }

        res.json({ success: true, message: "Appointment rescheduled successfully", tokenNumber });
    } catch (err) {
        console.error("[Reschedule Error]", err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// --- HELPER: Trigger Next Patient in Queue ---
async function triggerNextPatient(lastAptId) {
    try {
        // 1. Get details of the recently completed appointment
        const { data: lastApt } = await supabase
            .from('appointments')
            .select('doctor_name, appointment_date')
            .eq('id', lastAptId)
            .single();
        
        if (!lastApt) return;

        // 2. Find the NEXT 'Confirmed' appointment for the same doctor/date
        const { data: pendingApts, error } = await supabase
            .from('appointments')
            .select('id, patient_name, appointment_time, created_at')
            .eq('doctor_name', lastApt.doctor_name)
            .eq('appointment_date', lastApt.appointment_date)
            .eq('status', 'Confirmed');

        if (error) throw error;
        sortAppointmentsByTime(pendingApts);
        const nextApt = pendingApts && pendingApts.length > 0 ? pendingApts[0] : null;

        if (nextApt) {
            console.log(`[SmartQueue] Auto-starting next patient: ${nextApt.patient_name} (ID: ${nextApt.id})`);
            await supabase
                .from('appointments')
                .update({ status: 'In Progress' })
                .eq('id', nextApt.id);
            
            // Start timer for this new patient
            activeConsultations[nextApt.id] = Date.now();
        }
    } catch (e) {
        console.error("[SmartQueue] Handoff failed:", e.message);
    }
}

// --- NEW: UPDATE APPOINTMENT STATUS ---
app.patch('/api/appointments/:id/status', async (req, res) => {
    const { status } = req.body;
    const aptId = req.params.id;

    try {
        const { error } = await supabase
            .from('appointments')
            .update({ status })
            .eq('id', aptId);
        
        if (error) throw error;

        // --- Logic Transitions ---
        if (status === 'In Progress') {
            activeConsultations[aptId] = Date.now();
            console.log(`[SmartQueue] Manual Check-In for ${aptId}. Timer started.`);
        } 
        else if (status === 'Completed') {
            delete activeConsultations[aptId];
            console.log(`[SmartQueue] Manual Check-Out for ${aptId}. Triggering handoff.`);
            triggerNextPatient(aptId);
        }

        res.json({ success: true, message: `Status updated to ${status}` });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// --- DOCTOR: UPDATE WORKING HOURS (WITH RESET & AUTO-SHIFT LOGIC) ---
app.post('/api/doctor/working-hours', async (req, res) => {
    const { doctor_id, doctor_email, start_time, end_time, password } = req.body;
    const today = getTodayString(); // Global format: e.g. "April 18, 2026"
    const dbDate = new Date().toLocaleDateString('en-CA'); // For last_schedule_update DB field if needed (YYYY-MM-DD)

    try {
        // 1. Fetch current profile
        let profile = null;
        if (doctor_id && doctor_id.length > 20) {
            const { data } = await supabase.from('doctor_profiles').select('*').eq('id', doctor_id).maybeSingle();
            profile = data;
        }
        if (!profile && doctor_email) {
            const { data } = await supabase.from('doctor_profiles').select('*').ilike('email', doctor_email).maybeSingle();
            profile = data;
        }

        if (!profile) return res.status(404).json({ success: false, error: "Profile not found." });

        const oldStart = profile.start_time;
        const newStart = start_time;

        console.log(`[ShiftReset] Doctor: ${profile.full_name}, Today: ${today}, New Start: ${newStart}`);

        // 2. Logic for daily count
        let currentCount = (profile.last_schedule_update === dbDate) ? (profile.daily_update_count || 0) : 0;
        if (currentCount >= 2) {
            return res.status(403).json({ success: false, error: "Limit reached. Only two updates allowed per day." });
        }

        // 3. Update Doctor Profile
        const { error: profileErr } = await supabase
            .from('doctor_profiles')
            .update({ 
                start_time, 
                end_time, 
                last_schedule_update: dbDate,
                daily_update_count: currentCount + 1
            })
            .eq('id', profile.id);
        
        if (profileErr) throw profileErr;

        // 4. AUTO-SHIFT APPOINTMENTS
        if (oldStart && oldStart !== newStart) {
            const [oH, oM] = oldStart.split(':').map(val => parseInt(val) || 0);
            const [nH, nM] = newStart.split(':').map(val => parseInt(val) || 0);
            const offsetMinutes = (nH * 60 + nM) - (oH * 60 + oM);

            if (!isNaN(offsetMinutes) && offsetMinutes !== 0) {
                console.log(`[ShiftReset] Shifting today's appointments by ${offsetMinutes} mins for ${profile.full_name}`);
                
                // Fetch today's appointments (Matching standard format: "April 18, 2026")
                const { data: appts } = await supabase
                    .from('appointments')
                    .select('*')
                    .eq('doctor_name', profile.full_name)
                    .eq('appointment_date', today)
                    .in('status', ['Pending', 'Confirmed']);

                if (appts && appts.length > 0) {
                    console.log(`[ShiftReset] Found ${appts.length} appointments to update.`);
                    for (const apt of appts) {
                        if (!apt.appointment_time) continue;
                        
                        let [hPart, mPart] = apt.appointment_time.split(':');
                        let h = parseInt(hPart);
                        let m = parseInt(mPart); // parseInt handles trailing " AM" by stopping at the first non-digit
                        // Convert "09:00 AM" parts back to 24h for math
                        const isPM = apt.appointment_time.toLowerCase().includes('pm');
                        const isAM = apt.appointment_time.toLowerCase().includes('am');
                        
                        if (isPM && h !== 12) h += 12;
                        if (isAM && h === 12) h = 0;

                        let total = h * 60 + m + offsetMinutes;
                        if (total < 0) total += 1440;
                        total = total % 1440;
                        
                        // Convert back to "HH:mm AM/PM"
                        const nh24 = Math.floor(total / 60);
                        const nm = (total % 60).toString().padStart(2, '0');
                        
                        const period = nh24 >= 12 ? 'PM' : 'AM';
                        let nh12 = nh24 % 12;
                        if (nh12 === 0) nh12 = 12;
                        const formattedNewTime = `${nh12.toString().padStart(2, '0')}:${nm} ${period}`;

                        console.log(`[ShiftReset] Apt ID ${apt.id}: ${apt.appointment_time} -> ${formattedNewTime}`);

                        await supabase
                            .from('appointments')
                            .update({ appointment_time: formattedNewTime })
                            .eq('id', apt.id);
                    }
                } else {
                    console.log(`[ShiftReset] No appointments found for ${profile.full_name} on ${today}.`);
                }
            }
        }
        
        res.json({ success: true, count: currentCount + 1 });
    } catch (err) {
        console.error("[ShiftReset] Error:", err.message);
        res.status(400).json({ success: false, error: err.message });
    }
});

// --- DOCTOR: SAVE BREAK SLOTS ---
app.post('/api/doctor/save-breaks', async (req, res) => {
    const { doctor_id, breaks } = req.body;
    try {
        const { error } = await supabase
            .from('doctor_profiles')
            .update({ breaks })
            .eq('id', doctor_id);
        
        if (error) throw error;
        res.json({ success: true, message: "Break slots saved successfully!" });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});



// --- DOCTOR: EMERGENCY POSTPONE ALL TODAY'S APPOINTMENTS ---
app.post('/api/doctor/emergency-postpone', async (req, res) => {
    let { doctor_name, target_date } = req.body;
    if (!doctor_name) return res.status(400).json({ success: false, error: "Doctor name required." });

    // Normalize name (remove Dr. prefix etc)
    doctor_name = doctor_name.replace(/^Dr\.?\s*/i, '').trim();

    let finalTargetDateStr;
    if (target_date) {
        const [y, m, d] = target_date.split('-');
        const targetObj = new Date(parseInt(y), parseInt(m) - 1, parseInt(d));
        finalTargetDateStr = formatDate(targetObj);
    } else {
        const tomorrow = new Date();
        tomorrow.setDate(now.getDate() + 1);
        finalTargetDateStr = formatDate(tomorrow);
    }

    const todayStr = getTodayString();

    console.log(`[Emergency] Postponing all appointments for ${doctor_name} from ${todayStr} to ${finalTargetDateStr}`);

    try {
        // 1. Fetch appointments first so we can clear timers
        const { data: affectedApts, error: fetchErr } = await supabase
            .from('appointments')
            .select('id')
            .eq('doctor_name', doctor_name)
            .eq('appointment_date', todayStr)
            .in('status', ['Confirmed', 'In Progress']);

        if (fetchErr) throw fetchErr;
        if (!affectedApts || affectedApts.length === 0) {
            return res.json({ success: true, message: "No active appointments to postpone today.", count: 0 });
        }

        const affectedIds = affectedApts.map(a => a.id);

        // 2. Perform the update
        const { error: updateErr } = await supabase
            .from('appointments')
            .update({ 
                appointment_date: finalTargetDateStr,
                status: 'Confirmed' // Reset In-Progress back to Confirmed
            })
            .in('id', affectedIds);

        if (updateErr) throw updateErr;

        // 3. Cleanup: Remove from activeConsultations timers
        affectedIds.forEach(id => {
            if (activeConsultations[id]) {
                delete activeConsultations[id];
                console.log(`[Emergency] Cleared timer for ${id}`);
            }
        });

        res.json({ success: true, message: `Successfully postponed ${affectedIds.length} appointments.`, count: affectedIds.length });
    } catch (err) {
        console.error("[Emergency] Postpone failed:", err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// --- NEW: PATIENT CANCELLATION STATUS ---
app.get('/api/patient/:id/cancellation-status', async (req, res) => {
    const { id } = req.params;
    try {
        const today = new Date().toISOString().split('T')[0];
        const { count, error } = await supabase
            .from('appointments')
            .select('id', { count: 'exact', head: true })
            .eq('patient_id', id)
            .eq('status', 'Cancelled')
            .gte('created_at', today + 'T00:00:00Z');

        if (error) throw error;
        res.json({ success: true, remaining: Math.max(0, 5 - (count || 0)) });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// --- NEW: DELETE APPOINTMENT (Cancellation) ---
app.delete('/api/appointments/:id', async (req, res) => {
    const { id } = req.params;
    try {
        // 1. Get appointment details first (to check status and patient_id)
        const { data: apt, error: fetchErr } = await supabase
            .from('appointments')
            .select('patient_id, status, appointment_date')
            .eq('id', id)
            .single();

        if (fetchErr || !apt) {
            return res.status(404).json({ success: false, error: "Appointment not found" });
        }

        // 2. Perform deletion (or update status to Cancelled)
        // We use DELETE for now as requested, but usually, we update status.
        // Let's use UPDATE status='Cancelled' to keep history, but respond as requested.
        const { error: delErr } = await supabase
            .from('appointments')
            .update({ status: 'Cancelled' })
            .eq('id', id);

        if (delErr) throw delErr;

        // 3. Calculate remaining cancellations for today
        const today = new Date().toISOString().split('T')[0];
        const { count: cancelCount, error: countErr } = await supabase
            .from('appointments')
            .select('id', { count: 'exact', head: true })
            .eq('patient_id', apt.patient_id)
            .eq('status', 'Cancelled')
            .gte('created_at', today + 'T00:00:00Z');

        const remaining = Math.max(0, 5 - (cancelCount || 0));

        res.json({ success: true, remaining });
    } catch (err) {
        console.error("[Cancellation] Failed:", err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});


// =====================================================
// --- MEDICAL VAULT ROUTES ---
// =====================================================

// multer: store files in memory so we can pipe to Supabase Storage
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 8 * 1024 * 1024 } // 8 MB max (matches Supabase bucket limit)
});

// UPLOAD: POST /api/medical-records/upload
app.post('/api/medical-records/upload', upload.single('file'), async (req, res) => {
    try {
        const { patient_id, category } = req.body;
        if (!req.file) return res.status(400).json({ success: false, error: 'No file provided.' });
        if (!patient_id) return res.status(400).json({ success: false, error: 'patient_id required.' });

        const file = req.file;
        const ext = file.originalname.split('.').pop().toLowerCase();
        const safeName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
        const filePath = `${patient_id}/${Date.now()}_${safeName}`;

        // Upload to Supabase Storage bucket "medical-records"
        const { error: storageErr } = await supabase.storage
            .from('medical-records')
            .upload(filePath, file.buffer, {
                contentType: file.mimetype,
                upsert: false
            });

        if (storageErr) throw storageErr;

        // Save metadata to medical_records table
        const { data: record, error: dbErr } = await supabase
            .from('medical_records')
            .insert([{
                patient_id,
                family_member_id: req.body.family_member_id || null, // NEW: Link to family member
                file_name: file.originalname,
                file_path: filePath,
                file_type: ext,
                file_size: file.size,
                category: category || 'General',
                uploaded_by: req.body.uploaded_by || 'patient'
            }])
            .select()
            .single();

        if (dbErr) throw dbErr;

        res.json({ success: true, record });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// LIST: GET /api/medical-records/:patientId
app.get('/api/medical-records/:patientId', async (req, res) => {
    const { family_member_id } = req.query; // NEW: Optional filter
    try {
        let query = supabase
            .from('medical_records')
            .select('*')
            .eq('patient_id', req.params.patientId);
        
        if (family_member_id && family_member_id !== 'self') {
            query = query.eq('family_member_id', family_member_id);
        } else {
            query = query.is('family_member_id', null);
        }

        const { data, error } = await query.order('uploaded_at', { ascending: false });

        if (error) throw error;
        res.json({ success: true, data: data || [] });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// SIGNED URL: GET /api/medical-records/signed-url/:id  (for preview & download)
app.get('/api/medical-records/signed-url/:id', async (req, res) => {
    try {
        const { data: record, error: findErr } = await supabase
            .from('medical_records')
            .select('file_path, file_name')
            .eq('id', req.params.id)
            .single();

        if (findErr || !record) return res.status(404).json({ success: false, error: 'Record not found.' });

        const { data: urlData, error: urlErr } = await supabase.storage
            .from('medical-records')
            .createSignedUrl(record.file_path, 3600); // valid for 1 hour

        if (urlErr) throw urlErr;

        res.json({ success: true, url: urlData.signedUrl, fileName: record.file_name });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// DELETE: DELETE /api/medical-records/:id
app.delete('/api/medical-records/:id', async (req, res) => {
    try {
        // Fetch file path first
        const { data: record, error: findErr } = await supabase
            .from('medical_records')
            .select('file_path')
            .eq('id', req.params.id)
            .single();

        if (findErr || !record) return res.status(404).json({ success: false, error: 'Record not found.' });

        // Remove from Supabase Storage
        const { error: storageErr } = await supabase.storage
            .from('medical-records')
            .remove([record.file_path]);

        if (storageErr) throw storageErr;

        // Remove from DB
        const { error: dbErr } = await supabase
            .from('medical_records')
            .delete()
            .eq('id', req.params.id);

        if (dbErr) throw dbErr;

        res.json({ success: true, message: 'Record deleted successfully.' });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// =====================================================
// --- PRESCRIPTION ROUTES ---
// =====================================================

// CREATE: Doctor writes a prescription with medicines
// POST PRESCRIPTION: POST /api/prescriptions
app.post('/api/prescriptions', async (req, res) => {
    const { patient_id, appointment_id, doctor_name, patient_name, notes, medicines } = req.body;
    console.log('--- Prescription Request ---');
    console.log('Patient ID:', patient_id);
    console.log('Appointment ID:', appointment_id);
    console.log('Doctor Name:', doctor_name);
    console.log('Medicines Count:', (medicines || []).length);

    if (!patient_id || !doctor_name || !medicines || !medicines.length) {
        return res.status(400).json({ success: false, error: 'Patient ID, Doctor Name, and Medicines are required.' });
    }

    try {
        // Step 1: Insert prescription header
        const { data: prescription, error: rxErr } = await supabase
            .from('prescriptions')
            .insert([{ 
                patient_id, 
                appointment_id: appointment_id || null, 
                doctor_name, 
                patient_name: patient_name || '', 
                notes: notes || '' 
            }])
            .select()
            .single();

        if (rxErr) {
            console.error('Supabase Header Error:', rxErr);
            throw rxErr;
        }

        console.log('Rx Header Created ID:', prescription.id);

        // Step 2: Insert each medicine linked to this prescription
        const medicineRows = medicines.map(m => ({
            prescription_id: prescription.id,
            medicine_name: m.medicine_name,
            dosage: m.dosage || '',
            timing: m.timing || 'After Breakfast',
            duration_days: parseInt(m.duration_days) || 7,
            refill_reminder_days: parseInt(m.refill_reminder_days) || 3
        }));

        const { error: medErr } = await supabase
            .from('prescription_medicines')
            .insert(medicineRows);

        if (medErr) {
            console.error('Supabase Medicine Error:', medErr);
            throw medErr;
        }

        console.log('--- Rx Success ---');
        res.json({ success: true, prescription_id: prescription.id });
    } catch (err) {
        console.error('Global RX Error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// GET PATIENT'S PRESCRIPTIONS: GET /api/prescriptions/patient/:patientId
app.get('/api/prescriptions/patient/:patientId', async (req, res) => {
    const { patientId } = req.params;
    // console.log('Fetching Rx for Patient UUID:', patientId); // Reduced logging
    
    try {
        const { data: prescriptions, error } = await supabase
            .from('prescriptions')
            .select('*, prescription_medicines(*)')
            .eq('patient_id', patientId)
            .order('created_at', { ascending: false });

        if (error) throw error;
        
        console.log(`Found ${prescriptions ? prescriptions.length : 0} prescriptions`);
        res.json({ success: true, data: prescriptions || [] });
    } catch (err) {
        console.error('Fetch Rx error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});


// GET DOCTOR'S PRESCRIPTIONS: GET /api/prescriptions/doctor/:doctorName
app.get('/api/prescriptions/doctor/:doctorName', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('prescriptions')
            .select('*, prescription_medicines(*)')
            .ilike('doctor_name', `%${req.params.doctorName}%`)
            .order('created_at', { ascending: false });

        if (error) throw error;
        res.json({ success: true, data: data || [] });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// =====================================================

app.post('/api/appointments/:id/prescription', async (req, res) => {
    const { prescription } = req.body;
    try {
        const { error } = await supabase
            .from('appointments')
            .update({ prescription, status: 'Completed' })
            .eq('id', req.params.id);
            
        if (error) throw error;
        res.json({ success: true, message: "Prescription saved successfully!" });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// =====================================================
// --- MEDICINE SEARCH PROXY (Clinical Tables API) ---
// =====================================================

// Unified search for names and strengths
app.get('/api/medicine/search', async (req, res) => {
    const { terms } = req.query;
    if (!terms) return res.json({ success: true, results: [] });
    try {
        // Clinical Tables API - Returns [count, names, {STRENGTHS_AND_FORMS}, ...]
        const url = `https://clinicaltables.nlm.nih.gov/api/rxterms/v3/search?terms=${encodeURIComponent(terms)}&ef=STRENGTHS_AND_FORMS`;
        const response = await fetch(url);
        const data = await response.json();
        
        const count = data[0];
        const names = data[1] || [];
        const extraFields = data[2] || {};
        const allStrengths = extraFields['STRENGTHS_AND_FORMS'] || [];

        // Format into a more usable structure for frontend
        const results = names.map((name, index) => ({
            name: name,
            strengths: allStrengths[index] || []
        }));

        res.json({ success: true, results });
    } catch (err) {
        console.error('Proxy Search Error:', err.message);
        res.status(500).json({ success: false, error: 'Database connection failed' });
    }
});

// =====================================================


// --- HELPER: Auto-Complete Past Appointments ---
function autoCompletePastAppointments(appointments) {
    if (!appointments || appointments.length === 0) return appointments;
    const now = new Date();
    const idsToComplete = [];
    
    appointments.forEach(apt => {
        if (['Confirmed', 'Rescheduled', 'In Progress'].includes(apt.status)) {
            if (apt.appointment_date && apt.appointment_time) {
                const aptDate = new Date(`${apt.appointment_date} ${apt.appointment_time}`);
                if (!isNaN(aptDate)) {
                    // Consider it past if it's 1 hour after the appointment time
                    aptDate.setHours(aptDate.getHours() + 1);
                    if (now > aptDate) {
                        apt.status = 'Completed';
                        idsToComplete.push(apt.id);
                    }
                }
            }
        }
    });

    if (idsToComplete.length > 0) {
        supabase.from('appointments')
            .update({ status: 'Completed' })
            .in('id', idsToComplete)
            .then(() => console.log(`[Auto-Complete] Marked ${idsToComplete.length} appointments as Completed.`))
            .catch(err => console.error("[Auto-Complete] Error:", err.message));
    }
    
    return appointments;
}

app.get('/api/appointments/:userId', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('appointments')
            .select('*')
            .eq('patient_id', req.params.userId)
            .order('created_at', { ascending: false });
            
        if (error) throw error;
        const processedData = autoCompletePastAppointments(data);
        res.json({ success: true, data: processedData });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// --- APPOINTMENTS ROUTE: CANCEL (Soft Delete) ---
// --- APPOINTMENTS ROUTE: CANCEL (Soft Delete) with Limit ---
app.delete('/api/appointments/:id', async (req, res) => {
    try {
        const aptId = req.params.id;

        // 1. Fetch appointment details to get patient_id
        const { data: apt, error: fetchErr } = await supabase
            .from('appointments')
            .select('patient_id, appointment_date, appointment_time, status')
            .eq('id', aptId)
            .single();

        if (fetchErr || !apt) return res.status(404).json({ success: false, error: "Appointment not found." });
        if (apt.status === 'Cancelled') return res.status(400).json({ success: false, error: "Appointment is already cancelled." });

        const patientId = apt.patient_id;

        // 2. CHECK CANCELLATION LIMIT (5 per day)
        const todayStr = new Date().toISOString().split('T')[0]; // YYYY-MM-DD
        const { data: profile, error: profileErr } = await supabase
            .from('patient_profiles')
            .select('daily_cancellation_count, last_cancellation_date')
            .eq('id', patientId)
            .maybeSingle();

        if (profile) {
            let count = (profile.last_cancellation_date === todayStr) ? (profile.daily_cancellation_count || 0) : 0;
            if (count >= 5) {
                return res.status(403).json({ 
                    success: false, 
                    error: "Daily cancellation limit reached (5/5). Please contact support for further assistance." 
                });
            }
            
            // Increment count for later
            const newCount = count + 1;

            // 3. Calculate time difference
            const aptDateTime = new Date(`${apt.appointment_date} ${apt.appointment_time}`);
            const now = new Date();
            const diffMs = aptDateTime - now;
            const diffMins = diffMs / (1000 * 60);

            // 4. Restriction: Cannot cancel within 5 minutes
            if (diffMins < 5 && diffMins > -60) {
                return res.status(400).json({ 
                    success: false, 
                    error: "Cannot cancel appointment within 5 minutes of the scheduled time. Please contact the clinic." 
                });
            }

            // 5. Update Appointment AND Profile
            const { error: cancelErr } = await supabase
                .from('appointments')
                .update({ status: 'Cancelled' })
                .eq('id', aptId);
            
            if (cancelErr) throw cancelErr;

            await supabase
                .from('patient_profiles')
                .update({ 
                    daily_cancellation_count: newCount, 
                    last_cancellation_date: todayStr 
                })
                .eq('id', patientId);

            res.json({ success: true, message: "Appointment cancelled successfully", remaining: 5 - newCount });
        } else {
            // Fallback if profile not found (unlikely)
            res.status(404).json({ success: false, error: "Patient profile not found." });
        }
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// GET PATIENT CANCELLATION STATUS
app.get('/api/patient/:id/cancellation-status', async (req, res) => {
    try {
        const todayStr = new Date().toISOString().split('T')[0];
        const { data: profile, error } = await supabase
            .from('patient_profiles')
            .select('daily_cancellation_count, last_cancellation_date')
            .eq('id', req.params.id)
            .maybeSingle();

        if (error) throw error;
        
        const count = (profile && profile.last_cancellation_date === todayStr) ? (profile.daily_cancellation_count || 0) : 0;
        res.json({ success: true, count: count, remaining: Math.max(0, 5 - count) });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

app.get('/api/doctor-appointments/today', async (req, res) => {
    const doctorNameQuery = req.query.doctor_name;
    const dateQuery = req.query.date;

    const monthNames = ["January","February","March","April","May","June","July","August","September","October","November","December"];
    const selectedDate = dateQuery ? new Date(dateQuery) : new Date();
    let dd = selectedDate.getDate();
    if (dd < 10) dd = '0' + dd;
    const formattedDate = `${monthNames[selectedDate.getMonth()]} ${dd}, ${selectedDate.getFullYear()}`;

    try {
        let data;
        if (doctorNameQuery) {
            const normalizedName = doctorNameQuery.replace(/^Dr\.?\s*/i, '').trim();
            const result = await supabase
                .from('appointments')
                .select('*')
                .eq('appointment_date', formattedDate)
                .ilike('doctor_name', `%${normalizedName}%`);

            if (result.error) throw result.error;
            data = result.data || [];
            sortAppointmentsByTime(data);

            if (!data || !data.length) {
                // Fallback: show all appointments for the date if no doctor-specific matches exist
                const fallbackResult = await supabase
                    .from('appointments')
                    .select('*')
                    .eq('appointment_date', formattedDate);
                if (fallbackResult.error) throw fallbackResult.error;
                data = fallbackResult.data || [];
                sortAppointmentsByTime(data);
                const processedData = autoCompletePastAppointments(data);
                return res.json({ success: true, data: processedData, fallback: true, date: formattedDate });
            }
        } else {
            const result = await supabase
                .from('appointments')
                .select('*')
                .eq('appointment_date', formattedDate);
            if (result.error) throw result.error;
            data = result.data || [];
            sortAppointmentsByTime(data);
        }

        const processedData = autoCompletePastAppointments(data);
        res.json({ success: true, data: processedData, date: formattedDate });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// --- DOCTOR PORTAL: FETCH UNIQUE PATIENTS ---
app.get('/api/doctor-patients', async (req, res) => {
    const { doctor_name } = req.query;
    if (!doctor_name) return res.status(400).json({ success: false, error: "Doctor name required" });
    
    const normalizedName = doctor_name.replace(/^Dr\.?\s*/i, '').trim();
    try {
        const { data, error } = await supabase
            .from('appointments')
            .select('patient_id, patient_name, patient_age, appointment_date, purpose, status')
            .ilike('doctor_name', `%${normalizedName}%`)
            .order('created_at', { ascending: false });

        if (error) throw error;

        // Filter unique patients and keep track of their visit history
        const patientsMap = {};
        data.forEach(apt => {
            if (!patientsMap[apt.patient_name]) {
                patientsMap[apt.patient_name] = {
                    id: apt.patient_id,
                    name: apt.patient_name,
                    age: apt.patient_age || 'N/A',
                    lastVisit: apt.appointment_date,
                    note: apt.purpose || 'General Consultation',
                    status: apt.status === 'Completed' ? 'Healthy' : 'Follow-up',
                    history: []
                };
            }
            patientsMap[apt.patient_name].history.push(apt);
        });

        res.json({ success: true, data: Object.values(patientsMap) });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// --- QUEUE ROUTE: GET LIVE QUEUE ---
app.get('/api/queue/:userId', async (req, res) => {
    try {
        // Find user's upcoming appointment
        const { data: userApts, error: aptError } = await supabase
            .from('appointments')
            .select('*')
            .eq('patient_id', req.params.userId)
            .neq('status', 'Cancelled')
            .order('created_at', { ascending: false })
            .limit(1);

        if (aptError) throw aptError;

        if (userApts && userApts.length > 0) {
            const nextApt = userApts[0];

            if (nextApt.status === 'Completed') {
                return res.json({ success: true, tokenNumber: 0, peopleAhead: 0, waitTime: 0, doctor: nextApt.doctor_name, status: 'Completed' });
            }

            // Get all appointments for the same doctor on the same date
            const { data: docApts, error: docError } = await supabase
                .from('appointments')
                .select('*')
                .eq('doctor_name', nextApt.doctor_name)
                .eq('appointment_date', nextApt.appointment_date)
                .neq('status', 'Cancelled');
            
            if (docError) throw docError;
            sortAppointmentsByTime(docApts);

            // Get doctor's shift start time
            const { data: docData } = await supabase
                .from('doctor_profiles')
                .select('start_time')
                .ilike('full_name', `%${nextApt.doctor_name.replace(/^Dr\.?\s*/i, '').trim()}%`)
                .maybeSingle();

            let tokenNumber = 0;
            let currentSeeingToken = 0;
            let peopleAhead = 0;

            for(let i = 0; i < docApts.length; i++) {
                const currentToken = i + 1;
                if (docApts[i].id === nextApt.id) {
                    tokenNumber = currentToken;
                }
                
                if (docApts[i].status === 'In Progress') {
                    currentSeeingToken = currentToken;
                }

                // People ahead are those with earlier token numbers who are NOT completed
                if (docApts[i].id !== nextApt.id && docApts[i].status !== 'Completed' && (tokenNumber === 0 || i < tokenNumber - 1)) {
                    peopleAhead++;
                }
            }

            // If no one is explicitly "In Progress", assume the first non-completed patient is being seen
            if (currentSeeingToken === 0 && docApts.length > 0) {
                const firstActive = docApts.findIndex(a => a.status !== 'Completed' && a.status !== 'Cancelled');
                if (firstActive !== -1) currentSeeingToken = firstActive + 1;
            }

            res.json({ 
                success: true, 
                tokenNumber, 
                currentSeeingToken,
                peopleAhead,
                doctor: nextApt.doctor_name,
                doctorStartTime: docData?.start_time || "09:00 AM",
                appointmentTime: nextApt.appointment_time,
                appointmentDate: nextApt.appointment_date,
                waitTime: peopleAhead * 12,
                status: nextApt.status || 'Confirmed'
            });
        } else {
            res.json({ success: true, tokenNumber: 0, currentSeeingToken: 0, peopleAhead: 0, waitTime: 0, doctor: null, status: 'No appointment' });
        }
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// --- QUEUE ROUTE: GET SPECIFIC APPOINTMENT QUEUE ---
app.get('/api/appointment-queue/:appointmentId', async (req, res) => {
    try {
        const { data: apt, error: aptError } = await supabase
            .from('appointments')
            .select('*')
            .eq('id', req.params.appointmentId)
            .maybeSingle();

        if (aptError) throw aptError;
        if (!apt) return res.status(404).json({ success: false, error: "Appointment not found" });

        if (apt.status === 'Completed') {
            return res.json({ success: true, tokenNumber: 0, peopleAhead: 0, waitTime: 0, doctor: apt.doctor_name, status: 'Completed' });
        }

        // Get all appointments for the same doctor on the same date
        const { data: docApts, error: docError } = await supabase
            .from('appointments')
            .select('*')
            .eq('doctor_name', apt.doctor_name)
            .eq('appointment_date', apt.appointment_date)
            .neq('status', 'Cancelled');
        
        if (docError) throw docError;
        sortAppointmentsByTime(docApts);

        let tokenNumber = 0;
        let peopleAhead = 0;
        for(let i = 0; i < docApts.length; i++) {
            if (docApts[i].id === apt.id) {
                tokenNumber = i + 1;
                break;
            }
            if (docApts[i].status !== 'Completed') {
                peopleAhead++;
            }
        }

        res.json({ 
            success: true, 
            tokenNumber, 
            peopleAhead,
            doctor: apt.doctor_name,
            waitTime: peopleAhead * 12,
            status: apt.status || 'Confirmed'
        });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});



// --- CRON JOB: EMAIL + WHATSAPP APPOINTMENT REMINDERS (via Twilio) ---
// Schedule to run every day at 12:45 AM
cron.schedule('45 0 * * *', async () => {

    console.log("Running Daily Appointment Reminder Job (Email + WhatsApp)...");
    try {
        const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
        
        const targetDates = [];
        for (let i = 0; i <= 5; i++) {
            const d = new Date();
            d.setDate(d.getDate() + i);
            let dd = d.getDate();
            if (dd < 10) dd = '0' + dd;
            targetDates.push(`${monthNames[d.getMonth()]} ${dd}, ${d.getFullYear()}`);
        }
        
        console.log(`Checking appointments for: ${targetDates.join(', ')}`);

        const { data: appointments, error } = await supabase
            .from('appointments')
            .select('*')
            .in('appointment_date', targetDates);

        if (error) throw error;

        // Batch fetch patient email AND phone to avoid N+1 query problem
        const patientIds = [...new Set(appointments.map(apt => apt.patient_id).filter(id => id))];
        let profileMap = {};
        if (patientIds.length > 0) {
            const { data: profiles, error: profilesErr } = await supabase
                .from('patient_profiles')
                .select('id, email, phone_number')
                .in('id', patientIds);

            if (profilesErr) {
                console.error("Error fetching patient profiles for cron batch:", profilesErr.message);
            } else if (profiles) {
                profiles.forEach(p => { profileMap[p.id] = { email: p.email, phone: p.phone_number }; });
            }
        }

        for (const apt of appointments) {
            const profile = profileMap[apt.patient_id] || {};
            const patientEmail = profile.email || null;
            const patientPhone = profile.phone || apt.patient_phone || null;

            const emailBody = `Hello ${apt.patient_name},\n\nThis is a friendly reminder that you have an appointment with ${apt.doctor_name} for ${apt.department} on ${apt.appointment_date}.\n\nPlease arrive on time!\n\nRegards,\nDocSlot Team`;
            const aptDetails = { patient_name: apt.patient_name, date: apt.appointment_date, doctor_name: apt.doctor_name, department: apt.department, tokenNumber: "N/A" };

            // --- Email ---
            if (patientEmail) {
                try {
                    await transporter.sendMail({
                        from: `"DocSlot Reminders" <${process.env.EMAIL_USER}>`,
                        to: patientEmail,
                        subject: 'Appointment Reminder - DocSlot',
                        text: emailBody
                    });
                    console.log(`Email sent to ${apt.patient_name} (${patientEmail})`);
                } catch (emailErr) {
                    console.error(`Failed to send email to ${apt.patient_name}:`, emailErr.message);
                }
            }

            // --- WhatsApp (Meta) ---
            if (patientPhone) {
                await sendWhatsAppReminder(patientPhone, aptDetails);
            }
        }
    } catch (err) {
        console.error("Cron Job Error:", err);
    }
});

// --- TEST ROUTE: TRIGGER CRON MANUALLY (Email + WhatsApp) ---
app.get('/api/test-reminder', async (req, res) => {
    try {
        const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
        
        const targetDates = [];
        for (let i = 0; i <= 5; i++) {
            const d = new Date();
            d.setDate(d.getDate() + i);
            let dd = d.getDate();
            if (dd < 10) dd = '0' + dd;
            targetDates.push(`${monthNames[d.getMonth()]} ${dd}, ${d.getFullYear()}`);
        }
        
        const { data: appointments, error } = await supabase
            .from('appointments')
            .select('*')
            .in('appointment_date', targetDates);

        if (error) throw error;

        let emailsSent = 0;
        let whatsappSent = 0;

        const patientIds = [...new Set(appointments.map(apt => apt.patient_id).filter(id => id))];
        let profileMap = {};
        if (patientIds.length > 0) {
            const { data: profiles } = await supabase
                .from('patient_profiles')
                .select('id, email, phone_number')
                .in('id', patientIds);
            if (profiles) {
                profiles.forEach(p => { profileMap[p.id] = { email: p.email, phone: p.phone_number }; });
            }
        }
        
        for (const apt of appointments) {
            const profile = profileMap[apt.patient_id] || {};
            const patientEmail = profile.email || null;
            const patientPhone = profile.phone || apt.patient_phone || null;

            const emailBody = `Hello ${apt.patient_name},\n\nThis is a friendly reminder that you have an appointment with ${apt.doctor_name} for ${apt.department} on ${apt.appointment_date}.\n\nPlease arrive on time!\n\nRegards,\nDocSlot Team`;
            const aptDetails = { patient_name: apt.patient_name, date: apt.appointment_date, doctor_name: apt.doctor_name, department: apt.department, tokenNumber: "N/A" };

            if (patientEmail) {
                try {
                    await transporter.sendMail({
                        from: `"DocSlot Reminders" <${process.env.EMAIL_USER}>`,
                        to: patientEmail,
                        subject: 'Appointment Reminder - DocSlot',
                        text: emailBody
                    });
                    emailsSent++;
                } catch (emailErr) {
                    console.error("Test Route Email Error:", emailErr.message);
                }
            }

            if (patientPhone) {
                const sent = await sendWhatsAppReminder(patientPhone, aptDetails);
                if (sent) whatsappSent++;
            }
        }
            
        res.json({
            success: true,
            message: `Reminder job executed for ${targetDates.length} days.`,
            emailsSent,
            whatsappSent,
            totalAppointments: appointments.length,
            metaWaEnabled: !!process.env.META_WA_ACCESS_TOKEN
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- FORGOT PASSWORD ROUTE ---
// --- FORGOT PASSWORD ROUTE (CUSTOM EMAIL) ---
app.post('/api/forgot-password', async (req, res) => {
    const { email } = req.body;
    if (!email) return res.status(400).json({ success: false, error: 'Email is required.' });

    try {
        // Step 1: Generate secure recovery link via Supabase Admin
        const { data, error: linkError } = await supabase.auth.admin.generateLink({
            type: 'recovery',
            email,
            options: { redirectTo: `http://localhost:${PORT}/reset-password.html` }
        });

        if (linkError) return res.status(400).json({ success: false, error: linkError.message });

        const resetLink = data.properties.action_link;

        // Step 2: Construct Premium HTML Email Template
        const htmlContent = `
            <div style="font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 40px 20px; background-color: #f7fafc; color: #1a202c;">
                <div style="background-color: #ffffff; padding: 40px; border-radius: 24px; box-shadow: 0 10px 30px rgba(0,0,0,0.05); text-align: center; border: 1px solid #e2e8f0;">
                    
                    <!-- Logo Header -->
                    <div style="margin-bottom: 30px;">
                        <div style="width: 50px; height: 50px; background: #1667C2; border-radius: 12px; transform: rotate(45deg); display: inline-flex; align-items: center; justify-content: center; margin-bottom: 10px;">
                            <span style="color: white; transform: rotate(-45deg); font-weight: bold; font-size: 24px;">\u2764</span>
                        </div>
                        <h1 style="color: #1667C2; font-size: 26px; font-weight: 800; margin: 0; letter-spacing: -0.5px;">DocSlot</h1>
                        <p style="color: #718096; text-transform: uppercase; font-size: 11px; letter-spacing: 1.5px; font-weight: 700; margin-top: 5px;">Security Services</p>
                    </div>

                    <h2 style="font-family: 'Times New Roman', serif; font-size: 24px; color: #2d3748; margin-bottom: 15px;">Secure Password Reset</h2>
                    <p style="font-size: 15px; color: #4a5568; line-height: 1.6; margin-bottom: 30px;">
                        A recovery authorization has been requested for your medical portal account. To proceed with the credentials update, please use the button below. This link is valid for 1 hour.
                    </p>

                    <a href="${resetLink}" style="display: inline-block; padding: 16px 36px; background-color: #1667C2; color: #ffffff; text-decoration: none; font-weight: 800; border-radius: 14px; text-transform: uppercase; letter-spacing: 1px; font-size: 13px; box-shadow: 0 8px 20px rgba(22, 103, 194, 0.25);">
                        Authorize Reset &rarr;
                    </a>

                    <div style="margin-top: 40px; padding-top: 30px; border-top: 1px solid #edf2f7; text-align: center;">
                        <p style="font-size: 12px; color: #a0aec0; margin-bottom: 4px;">If you did not request this, please ignore this email or contact clinic support.</p>
                        <p style="font-size: 11px; color: #cbd5e0;">&copy; 2026 DocSlot Health Systems. All rights reserved.</p>
                    </div>
                </div>
            </div>
        `;

        // Step 3: Send via NodeMailer
        await transporter.sendMail({
            from: `"DocSlot Security" <${process.env.EMAIL_USER}>`,
            to: email,
            subject: 'Authorized Password Reset - DocSlot',
            html: htmlContent,
            text: `Authorized Reset: ${resetLink}`
        });

        res.json({ success: true, message: 'Custom reset link sent! Check your inbox.' });

    } catch (err) {
        console.error("[Auth] Reset failed:", err.message);
        res.status(500).json({ success: false, error: "System error occurred during reset." });
    }
});

// =====================================================
// --- VITAL SIGNS ROUTES ---
// =====================================================
app.post('/api/vitals', async (req, res) => {
    const { patient_id, type, value, unit } = req.body;
    try {
        const { data, error } = await supabase
            .from('vital_signs')
            .insert([{ patient_id, type, value, unit }])
            .select()
            .single();
        
        if (error) throw error;
        res.json({ success: true, data });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

app.get('/api/vitals/:patientId', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('vital_signs')
            .select('*')
            .eq('patient_id', req.params.patientId)
            .order('created_at', { ascending: true });
        
        if (error) throw error;
        res.json({ success: true, data: data || [] });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// Duplicate reviews routes removed (consolidated at line 625)



// --- SMART QUEUE AUTOMATION: AUTO 'IN PROGRESS' & AUTO 'CHECK-OUT' ---
setInterval(async () => {
    const todayStr = getTodayString();
    const now = new Date();
    const currentTimeStr = now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });

    try {
        // --- 1. Auto 'In Progress' for scheduled slots ---
        const { data: todayApts } = await supabase
            .from('appointments')
            .select('id, appointment_time')
            .eq('appointment_date', todayStr)
            .eq('status', 'Confirmed');

        for (const apt of (todayApts || [])) {
            if (apt.appointment_time === currentTimeStr) {
                console.log(`[SmartQueue] Auto-transitioning Apt ID ${apt.id} to 'In Progress'`);
                await supabase.from('appointments').update({ status: 'In Progress' }).eq('id', apt.id);
                activeConsultations[apt.id] = Date.now(); // Start 15 min timer
            }
        }

        // --- 2. Auto 'Completed' after 15 minutes ---
        const timeoutMs = 15 * 60 * 1000;
        for (const aptId in activeConsultations) {
            const startTime = activeConsultations[aptId];
            if (Date.now() - startTime >= timeoutMs) {
                console.log(`[SmartQueue] 15-minute timeout hit for ${aptId}. Auto-completing.`);
                await supabase.from('appointments').update({ status: 'Completed' }).eq('id', aptId);
                delete activeConsultations[aptId];
                triggerNextPatient(aptId); // Trigger handoff
            }
        }
    } catch (e) {
        console.error("[SmartQueue] Error in background automation:", e.message);
    }
}, 60000); // Check every minute

// --- GLOBAL ERROR HANDLER ---
app.use((err, req, res, next) => {
    if (err) {
        console.error("Global Error Handler caught:", err.message);
        res.status(err.status || 500).json({ success: false, error: err.message || "Internal Server Error" });
    } else {
        next();
    }
});

// =====================================================
// --- AI LAB ANALYST: Gemini Vision Analysis ---
// =====================================================
app.post('/api/ai/analyze-report', async (req, res) => {
    const { recordId } = req.body;
    if (!recordId) return res.status(400).json({ success: false, error: "Record ID required" });

    try {
        // 1. Get file path from DB
        const { data: record, error: findErr } = await supabase
            .from('medical_records')
            .select('file_path, file_name, file_type')
            .eq('id', recordId)
            .single();

        if (findErr || !record) return res.status(404).json({ success: false, error: 'Record not found.' });

        // 2. Download file from Supabase Storage
        const { data: fileData, error: downloadErr } = await supabase.storage
            .from('medical-records')
            .download(record.file_path);

        if (downloadErr) throw downloadErr;

        // 3. Convert to Base64 for Gemini
        const buffer = Buffer.from(await fileData.arrayBuffer());
        const base64Data = buffer.toString('base64');

        // 4. Determine MIME type
        let mimeType = 'image/jpeg';
        if (record.file_type === 'pdf') mimeType = 'application/pdf';
        else if (record.file_type === 'png') mimeType = 'image/png';

        // 5. Call Gemini
        const model = genAI.getGenerativeModel({ model: "gemini-1.5-flash" });
        const prompt = `
            You are a professional Medical Lab Analyst. Analyze this lab report/document and provide a clear, simple explanation.
            Include:
            1. **Summary**: A high-level overview of what this report is (e.g., Blood Test, Radiology, etc).
            2. **Key Findings**: Any values that are out of range or important metrics.
            3. **Simple Terms**: Explain medical jargon in plain, reassuring English.
            4. **Actionable Advice**: Suggest what the user should discuss with their doctor.
            5. **Disclaimer**: "This is an AI summary for informational purposes. Always consult your doctor for a formal diagnosis."
            
            Keep the tone professional and empathetic. Use markdown formatting with bold headers.
        `;

        const result = await model.generateContent([
            prompt,
            {
                inlineData: {
                    data: base64Data,
                    mimeType: mimeType
                }
            }
        ]);

        const responseText = result.response.text();
        res.json({ success: true, analysis: responseText });

    } catch (err) {
        console.error("[AI Analysis ERROR]", err);
        res.status(500).json({ success: false, error: err.message || "AI Analysis failed" });
    }
});

// =====================================================
// --- FAMILY MANAGEMENT ROUTES ---
// =====================================================
app.post('/api/family-members', async (req, res) => {
    const { primary_user_id, full_name, relationship, age, gender, blood_group } = req.body;
    try {
        const { data, error } = await supabase
            .from('family_members')
            .insert([{ primary_user_id, full_name, relationship, age, gender, blood_group }])
            .select()
            .single();
        
        if (error) throw error;
        res.json({ success: true, data });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

app.get('/api/family-members/:userId', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('family_members')
            .select('*')
            .eq('primary_user_id', req.params.userId);
        
        if (error) throw error;
        res.json({ success: true, data: data || [] });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// Update family member details
app.patch('/api/family-members/:id', async (req, res) => {
    const { full_name, relationship, age, gender, blood_group } = req.body;
    try {
        const { data, error } = await supabase
            .from('family_members')
            .update({ full_name, relationship, age, gender, blood_group })
            .eq('id', req.params.id)
            .select()
            .single();
        
        if (error) throw error;
        res.json({ success: true, data });
    } catch (err) {
        console.error("[Family Update ERROR]", err);
        res.status(400).json({ success: false, error: err.message });
    }
});

// Upload family member avatar
app.post('/api/family-members/:id/avatar', uploadAvatar.single('avatar'), async (req, res) => {
    if (!req.file) return res.status(400).json({ success: false, error: 'No image uploaded' });
    const memberId = req.params.id;

    try {
        const model = genAI.getGenerativeModel({ model: "gemini-1.5-flash" });
        const imagePart = {
            inlineData: {
                data: req.file.buffer.toString("base64"),
                mimeType: req.file.mimetype
            }
        };
        const prompt = "Analyze this image. Does it clearly contain a real human face? Reply with EXACTLY the word YES or NO. No other text.";
        const aiResult = await model.generateContent([prompt, imagePart]);
        if (!aiResult.response.text().toUpperCase().includes("YES")) {
            return res.status(400).json({ success: false, error: "AI Verification Failed: Image must contain a human face." });
        }

        const fileExt = req.file.originalname.split('.').pop();
        const fileName = `fam-${memberId}-${Date.now()}.${fileExt}`;
        const { error: uploadError } = await supabase.storage.from('avatars').upload(fileName, req.file.buffer, { contentType: req.file.mimetype });
        if (uploadError) throw uploadError;
        const { data: { publicUrl } } = supabase.storage.from('avatars').getPublicUrl(fileName);
        const { error: dbError } = await supabase.from('family_members').update({ avatar_url: publicUrl }).eq('id', memberId);
        if (dbError) throw dbError;
        res.json({ success: true, avatarUrl: publicUrl });
    } catch (err) {
        console.error("[Family Avatar ERROR]", err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// Start the server
app.listen(PORT, () => {
    console.log(`Server is running successfully!`);
    console.log(`Visit http://localhost:${PORT} in your browser.`);
});