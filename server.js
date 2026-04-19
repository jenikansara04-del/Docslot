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
    return str.replace(/[^0-9]/g, '').slice(0, 10);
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
async function sendWhatsAppReminder(toPhone, aptDetails) {
    if (!process.env.META_WA_ACCESS_TOKEN || !process.env.META_WA_PHONE_NUMBER_ID) {
        console.log('Meta credentials missing (META_WA_ACCESS_TOKEN or META_WA_PHONE_NUMBER_ID).');
        return false;
    }
    
    // Normalize: strip spaces/dashes and ensure country code
    let phone = toPhone.replace(/[\s\-()]/g, '');
    if (phone.startsWith('+')) phone = phone.slice(1);
    if (phone.length === 10) phone = '91' + phone; // default to India if no country code

    try {
        const response = await fetch(`https://graph.facebook.com/v19.0/${process.env.META_WA_PHONE_NUMBER_ID}/messages`, {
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
                    name: "appointment_confirmation",
                    language: {
                        code: "en"
                    },
                    components: [
                        {
                            type: "header",
                            parameters: [
                                {
                                    type: "image",
                                    image: {
                                        link: process.env.META_WA_HEADER_IMAGE_URL || "https://images.unsplash.com/photo-1538108149393-fbbd81895907?q=80&w=1000&auto=format&fit=crop"
                                    }
                                }
                            ]
                        },
                        {
                            type: "body",
                            parameters: [
                                { type: "text", text: aptDetails.patient_name || "Patient" },
                                { type: "text", text: aptDetails.date || "TBD" },
                                { type: "text", text: aptDetails.doctor_name || "Doctor" },
                                { type: "text", text: aptDetails.department || "General" },
                                { type: "text", text: (aptDetails.tokenNumber || "").toString() }
                            ]
                        }
                    ]
                }
            })
        });

        const data = await response.json();
        
        if (!response.ok) {
            console.error(`Meta API Error for ${phone}:`, JSON.stringify(data));
            return false;
        }

        console.log(`Meta WhatsApp template sent to ${phone}`);
        return true;
    } catch (err) {
        console.error(`Meta WhatsApp request failed for ${phone}:`, err.message);
        return false;
    }
}

const app = express();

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
    try {
        const [ { data: apts }, { data: rx }, { data: records } ] = await Promise.all([
            supabase.from('appointments').select('*').eq('patient_id', patientId).order('created_at', { ascending: false }),
            supabase.from('prescriptions').select('*').eq('patient_id', patientId).order('created_at', { ascending: false }),
            supabase.from('medical_records').select('*').eq('patient_id', patientId).order('uploaded_at', { ascending: false })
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
            const tableName = profileData.role === 'doctor' ? 'doctor_profiles' : 'patient_profiles';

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
        const [ { data: patientProfile }, { data: doctorProfile } ] = await Promise.all([
            supabase.from('patient_profiles').select('*').eq('id', data.session.user.id).maybeSingle(),
            supabase.from('doctor_profiles').select('*').eq('id', data.session.user.id).maybeSingle()
        ]);
        
        const profile = patientProfile || doctorProfile;
        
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
        const [ { data: patientProfile }, { data: doctorProfile } ] = await Promise.all([
            supabase.from('patient_profiles').select('*').eq('id', req.params.id).maybeSingle(),
            supabase.from('doctor_profiles').select('*').eq('id', req.params.id).maybeSingle()
        ]);
        
        const profile = patientProfile || doctorProfile;
        
        if (profile) {
            res.json({ success: true, profile });
        } else {
            res.json({ success: false, message: "Profile not found" });
        }
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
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
        const tableName = role === 'doctor' ? 'doctor_profiles' : 'patient_profiles';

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
        const tableName = role === 'doctor' ? 'doctor_profiles' : 'patient_profiles';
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

        while (current < endTime && iterations < MAX_ITERATIONS) {
            iterations++;
            const timeStr = current.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true }).toUpperCase();
            
            // SKIP if it's already booked OR if it's a break slot
            if (!bookedTimes.has(timeStr) && !breakList.has(timeStr)) {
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

// --- APPOINTMENTS ROUTE: CREATE ---
app.post('/api/appointments', async (req, res) => {
    let { patient_id, patient_name, patient_age, patient_phone, department, doctor_name, appointment_date, purpose } = req.body;
    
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
        // Check if patient already has an appointment with this doctor on this specific date
        const { data: existingApt, error: checkError } = await supabase
            .from('appointments')
            .select('id')
            .eq('patient_id', patient_id)
            .eq('doctor_name', doctor_name)
            .eq('appointment_date', appointment_date)
            .neq('status', 'Cancelled')
            .limit(1);

        if (checkError) throw checkError;
        if (existingApt && existingApt.length > 0) {
            return res.status(400).json({ 
                success: false, 
                error: `You already have an appointment with ${doctor_name} on ${appointment_date}.` 
            });
        }

        // --- NEW: Calculate Time Slot ---
        const assignedTime = await getNextAvailableSlot(doctor_name, appointment_date);
        if (assignedTime === "Full") {
            return res.status(400).json({ success: false, error: "Sorry, all slots for this doctor are full on the selected date." });
        }
        if (assignedTime === "Error") {
            return res.status(500).json({ success: false, error: "Internal error calculating available slots." });
        }

        const { data: newApt, error: insertError } = await supabase
            .from('appointments')
            .insert([{
                patient_id, patient_name, patient_age, patient_phone, department, doctor_name, appointment_date, purpose,
                appointment_time: assignedTime, // Saving the auto-assigned time
                status: 'Confirmed' // Explicitly setting initial status
            }])
            .select()
            .single();
            
        if (insertError) throw insertError;

        // Calculate Token Number by finding this appointment's specific position in the queue
        const { data: queueData, error: queueError } = await supabase
            .from('appointments')
            .select('id')
            .eq('doctor_name', doctor_name)
            .eq('appointment_date', appointment_date)
            .neq('status', 'Cancelled')
            .order('created_at', { ascending: true })
            .order('id', { ascending: true });

        if (queueError) throw queueError;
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
            }).catch(() => {});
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
        const { data: nextApt, error } = await supabase
            .from('appointments')
            .select('id, patient_name')
            .eq('doctor_name', lastApt.doctor_name)
            .eq('appointment_date', lastApt.appointment_date)
            .eq('status', 'Confirmed')
            .order('created_at', { ascending: true })
            .limit(1)
            .maybeSingle();

        if (error) throw error;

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

        res.json({ 
            success: true, 
            message: `Successfully postponed ${affectedIds.length} appointments to ${finalTargetDateStr}.`,
            count: affectedIds.length,
            newDate: finalTargetDateStr
        });
    } catch (err) {
        console.error("[Emergency] Postpone failed:", err.message);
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
    try {
        const { data, error } = await supabase
            .from('medical_records')
            .select('*')
            .eq('patient_id', req.params.patientId)
            .order('uploaded_at', { ascending: false });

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


app.get('/api/appointments/:userId', async (req, res) => {
    try {
        const { data, error } = await supabase
            .from('appointments')
            .select('*')
            .eq('patient_id', req.params.userId)
            .order('created_at', { ascending: false });
            
        if (error) throw error;
        res.json({ success: true, data });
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
                .ilike('doctor_name', `%${normalizedName}%`)
                .order('created_at', { ascending: true });

            if (result.error) throw result.error;
            data = result.data || [];

            if (!data || !data.length) {
                // Fallback: show all appointments for the date if no doctor-specific matches exist
                const fallbackResult = await supabase
                    .from('appointments')
                    .select('*')
                    .eq('appointment_date', formattedDate)
                    .order('created_at', { ascending: true });
                if (fallbackResult.error) throw fallbackResult.error;
                data = fallbackResult.data;
                return res.json({ success: true, data, fallback: true, date: formattedDate });
            }
        } else {
            const result = await supabase
                .from('appointments')
                .select('*')
                .eq('appointment_date', formattedDate)
                .order('created_at', { ascending: true });
            if (result.error) throw result.error;
            data = result.data;
        }

        res.json({ success: true, data, date: formattedDate });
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
                .neq('status', 'Cancelled')
                .order('created_at', { ascending: true })
                .order('id', { ascending: true }); // added secondary sort for stability
            
            if (docError) throw docError;

            let tokenNumber = 0;
            let peopleAhead = 0;
            let found = false;

            for(let i = 0; i < docApts.length; i++) {
                if (docApts[i].id === nextApt.id) {
                    tokenNumber = i + 1;
                    found = true;
                    break;
                }
                // Only count those who are not completed as being "ahead" in the wait sense
                if (docApts[i].status !== 'Completed') {
                    peopleAhead++;
                }
            }

            const waitTime = peopleAhead * 12; // assume 12 mins per patient in front
            
            res.json({ 
                success: true, 
                tokenNumber: tokenNumber, 
                peopleAhead: peopleAhead,
                doctor: nextApt.doctor_name,
                waitTime: waitTime,
                status: nextApt.status || 'Confirmed'
            });
        } else {
            res.json({ success: true, tokenNumber: 0, peopleAhead: 0, waitTime: 0, doctor: null, status: 'No appointment' });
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
            .neq('status', 'Cancelled')
            .order('created_at', { ascending: true })
            .order('id', { ascending: true }); // added secondary sort for stability
        
        if (docError) throw docError;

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
        const tomorrow = new Date();
        tomorrow.setDate(tomorrow.getDate() + 1);
        
        const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
        let dd = tomorrow.getDate();
        if(dd < 10) dd = '0' + dd;
        const formattedDate = `${monthNames[tomorrow.getMonth()]} ${dd}, ${tomorrow.getFullYear()}`;
        
        console.log(`Checking appointments for: ${formattedDate}`);

        const { data: appointments, error } = await supabase
            .from('appointments')
            .select('*')
            .eq('appointment_date', formattedDate);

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
            const waBody = `*DocSlot Reminder* \uD83C\uDFE5\n\nHello *${apt.patient_name}*!\n\nYou have an appointment with *${apt.doctor_name}* (${apt.department}) on *${apt.appointment_date}*.\n\nPlease arrive on time! \uD83D\uDE4F\n\n_\u2014 DocSlot Team_`;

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

            // --- WhatsApp (Twilio) ---
            if (patientPhone) {
                await sendWhatsAppReminder(patientPhone, waBody);
            }
        }
    } catch (err) {
        console.error("Cron Job Error:", err);
    }
});

// --- TEST ROUTE: TRIGGER CRON MANUALLY (Email + WhatsApp) ---
app.get('/api/test-reminder', async (req, res) => {
    try {
        const tomorrow = new Date();
        tomorrow.setDate(tomorrow.getDate() + 1);
        const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
        let dd = tomorrow.getDate();
        if(dd < 10) dd = '0' + dd;
        const formattedDate = `${monthNames[tomorrow.getMonth()]} ${dd}, ${tomorrow.getFullYear()}`;
        
        const { data: appointments, error } = await supabase
            .from('appointments')
            .select('*')
            .eq('appointment_date', formattedDate);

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
            const waBody = `*DocSlot Reminder* \uD83C\uDFE5\n\nHello *${apt.patient_name}*!\n\nYou have an appointment with *${apt.doctor_name}* (${apt.department}) on *${apt.appointment_date}*.\n\nPlease arrive on time! \uD83D\uDE4F\n\n_\u2014 DocSlot Team_`;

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
                const sent = await sendWhatsAppReminder(patientPhone, waBody);
                if (sent) whatsappSent++;
            }
        }
            
        res.json({
            success: true,
            message: `Reminder job executed for ${formattedDate}.`,
            emailsSent,
            whatsappSent,
            totalAppointments: appointments.length,
            twilioEnabled: !!twilioClient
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

// =====================================================
// --- DOCTOR REVIEWS ROUTES ---
// =====================================================
app.post('/api/reviews', async (req, res) => {
    const { patient_id, doctor_name, appointment_id, rating, comment } = req.body;
    try {
        const { data, error } = await supabase
            .from('reviews')
            .insert([{ patient_id, doctor_name, appointment_id, rating, comment }])
            .select()
            .single();
            
        if (error) throw error;
        res.json({ success: true, data });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});


app.get('/api/doctor-reviews/:doctorName', async (req, res) => {
    const name = req.params.doctorName.replace(/^Dr\.?\s*/i, '').trim();
    try {
        const { data, error } = await supabase
            .from('reviews')
            .select('*')
            .ilike('doctor_name', `%${name}%`)
            .order('created_at', { ascending: false });
            
        if (error) throw error;
        res.json({ success: true, data: data || [] });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});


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

// Start the server
app.listen(PORT, () => {
    console.log(`Server is running successfully!`);
    console.log(`Visit http://localhost:${PORT} in your browser.`);
});