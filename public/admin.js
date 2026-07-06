let allAppointments = [];

// HELPER: FETCH WITH ADMIN CONTEXT
async function adminFetch(url, options = {}) {
    const profile = JSON.parse(localStorage.getItem('docslot_profile') || '{}');
    const headers = {
        ...options.headers,
        'x-admin-email': profile.email || 'System Admin'
    };
    if (options.body && !(options.body instanceof FormData)) {
        headers['Content-Type'] = 'application/json';
    }
    return fetch(url, { ...options, headers });
}

function switchTab(tabId, el) {
    document.querySelectorAll('.tab-pane').forEach(p => p.classList.remove('active'));
    document.querySelectorAll('.tab-link').forEach(l => l.classList.remove('active'));
    document.getElementById(tabId).classList.add('active');
    el.classList.add('active');
    
    switch(tabId) {
        case 'overview': loadStats(); break;
        case 'users': fetchUsers(); break;
        case 'doctors': fetchDoctors(); break;
        case 'appointments': fetchAppointments(); break;
        case 'specialties': fetchSpecialties(); break;
        case 'messages': fetchMessages(); break;
        case 'reviews': fetchReviews(); break;
        case 'system': 
            fetchHealth();
            fetchAuditLogs();
            break;
    }
}

// --- AUTH & RBAC LOGIC ---
let currentAdmin = null;

async function checkAdminAuth() {
    const urlParams = new URLSearchParams(window.location.search);
    const token = urlParams.get('token');

    if (token) {
        // Verify Magic Link
        try {
            const res = await fetch(`/api/admin/auth/verify?token=${token}`);
            const data = await res.json();
            if (data.success) {
                localStorage.setItem('docslot_admin_session', JSON.stringify(data.admin));
                currentAdmin = data.admin;
                window.history.replaceState({}, document.title, window.location.pathname);
            } else {
                alert("Login failed: " + data.error);
            }
        } catch (e) { console.error(e); }
    } else {
        const saved = localStorage.getItem('docslot_admin_session');
        if (saved) currentAdmin = JSON.parse(saved);
    }

    if (!currentAdmin) {
        document.getElementById('adminLoginOverlay').style.display = 'flex';
        return;
    }

    document.getElementById('adminLoginOverlay').style.display = 'none';
    applyRBAC();
    loadStats();
    switchTab('overview', document.querySelector('.tab-link'));
}

function applyRBAC() {
    const role = currentAdmin.role || 'admin';
    const tabs = {
        owner: ['overview', 'users', 'doctors', 'appointments', 'specialties', 'messages', 'reviews', 'system'],
        admin: ['overview', 'users', 'doctors', 'appointments', 'messages', 'reviews'],
        dev: ['overview', 'specialties', 'system']
    };
    const allowed = tabs[role] || tabs.admin;
    
    document.querySelectorAll('.tab-link').forEach(link => {
        const tabId = link.getAttribute('onclick').match(/'([^']+)'/)[1];
        if (allowed.includes(tabId)) {
            link.style.display = 'block';
        } else {
            link.style.display = 'none';
        }
    });
}

async function requestMagicLink() {
    const email = document.getElementById('adminLoginEmail').value.trim();
    if (!email) return alert("Email required.");
    
    const btn = document.getElementById('btnSendMagicLink');
    const status = document.getElementById('loginStatus');
    
    btn.disabled = true;
    status.innerText = "Sending link...";
    
    try {
        const res = await fetch('/api/admin/auth/magic-link', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email })
        });
        const data = await res.json();
        if (data.success) {
            status.innerHTML = '<span style="color:#10b981;">Check your email! Link sent.</span>';
        } else {
            status.innerHTML = `<span style="color:#ef4444;">${data.error}</span>`;
            btn.disabled = false;
        }
    } catch (e) { status.innerText = "Network error."; btn.disabled = false; }
}

window.onload = () => {
    checkAdminAuth();
    if (window.lucide) lucide.createIcons();
};


async function loadStats() {
    try {
        const res = await fetch('/api/admin/stats');
        const data = await res.json();
        if (data.success) {
            document.getElementById('count-patients').innerText = data.stats.patients;
            document.getElementById('count-doctors').innerText = data.stats.doctors;
            document.getElementById('count-appointments').innerText = data.stats.appointments;
            
            const revenueEl = document.getElementById('total-revenue');
            if (revenueEl) revenueEl.innerText = `$${data.stats.totalRevenue.toLocaleString()}`;
            
            document.getElementById('count-pending-docs').innerText = data.stats.pendingVerifications;
            document.getElementById('count-today-signups').innerText = data.stats.todaySignups;
        }
    } catch (e) {
        console.error("Failed to load admin stats", e);
    }
}

let modalResolve = null;

function closeBroadcastModal(isConfirmed) {
    document.getElementById('broadcastConfirmModal').classList.remove('active');
    if (modalResolve) modalResolve(isConfirmed);
}

async function sendSystemAlert() {
    const msg = document.getElementById('broadcastMsg').value.trim();
    if (!msg) return alert("Please enter a message.");
    
    // Show neumorphic modal and wait for user choice
    document.getElementById('broadcastConfirmModal').classList.add('active');
    if (window.lucide) lucide.createIcons();
    
    const isConfirmed = await new Promise(resolve => { modalResolve = resolve; });
    if (!isConfirmed) return;

    const btn = document.getElementById('btnBroadcast');
    btn.disabled = true; btn.innerText = "Sending...";
    try {
        const res = await adminFetch('/api/admin/send-alert', {
            method: 'POST',
            body: JSON.stringify({ message: msg })
        });
        const data = await res.json();
        if (data.success) { 
            alert(data.message); 
            document.getElementById('broadcastMsg').value = ''; 
        } else {
            alert("Broadcast Failed: " + data.error);
        }
    } catch (e) { alert("Network error."); }
    finally { btn.disabled = false; btn.innerHTML = '<i data-lucide="send" style="width:18px;height:18px;margin-right:8px;"></i> Send Broadcast'; lucide.createIcons(); }
}

async function loadAnalytics() {
    try {
        const res = await fetch('/api/admin/analytics');
        const { data } = await res.json();
        renderCharts(data);
    } catch (e) { console.error(e); }
}

function renderCharts(data) {
    // Growth Chart
    const ctxGrowth = document.getElementById('growthChart').getContext('2d');
    const dates = [...new Set([...data.patients, ...data.doctors].map(u => new Date(u.created_at).toLocaleDateString()))].sort();
    new Chart(ctxGrowth, {
        type: 'line',
        data: {
            labels: dates,
            datasets: [{
                label: 'Total Users',
                data: dates.map(d => data.patients.filter(p => new Date(p.created_at).toLocaleDateString() <= d).length + data.doctors.filter(p => new Date(p.created_at).toLocaleDateString() <= d).length),
                borderColor: '#1667C2', fill: true, backgroundColor: 'rgba(22,103,194,0.1)', tension: 0.4
            }]
        },
        options: {
            responsive: true,
            maintainAspectRatio: false
        }
    });

    // Distribution Chart
    const ctxDist = document.getElementById('aptDistributionChart').getContext('2d');
    const stats = { Confirmed: 0, Completed: 0, Cancelled: 0, 'In Progress': 0 };
    data.appointments.forEach(a => stats[a.status]++);
    new Chart(ctxDist, {
        type: 'doughnut',
        data: {
            labels: Object.keys(stats),
            datasets: [{ data: Object.values(stats), backgroundColor: ['#34A853', '#1667C2', '#ef4444', '#f59e0b'] }]
        },
        options: { 
            responsive: true,
            maintainAspectRatio: false,
            plugins: { legend: { position: 'bottom' } }, 
            cutout: '70%' 
        }
    });
}

async function fetchAppointments() {
    try {
        const res = await fetch('/api/admin/all-appointments');
        const data = await res.json();
        if (data.success) {
            allAppointments = data.appointments;
            renderAppointments();
        }
    } catch (e) { console.error(e); }
}

function renderAppointments() {
    const query = document.getElementById('aptSearchInput').value.toLowerCase();
    const filtered = allAppointments.filter(a => 
        (a.patient_name || '').toLowerCase().includes(query) || 
        (a.doctor_name || '').toLowerCase().includes(query)
    );
    
    // Get local date string in YYYY-MM-DD format
    const today = new Date();
    // Use local timezone to match the date picker
    const todayStr = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
    
    document.getElementById('aptTableBody').innerHTML = filtered.map(a => {
        const isToday = a.appointment_date === todayStr;
        const isCancellable = isToday && a.status !== 'Cancelled';
        
        return `
        <tr>
            <td style="font-weight:700;">${a.patient_name}</td>
            <td>Dr. ${a.doctor_name}</td>
            <td>${a.appointment_date} <br><small>${a.appointment_time}</small></td>
            <td><span class="badge" style="background:#f1f5f9; color:#475569;">${a.status}</span></td>
            <td style="font-size:12px;">${a.purpose}</td>
            <td>
                ${isCancellable ? 
                    `<button class="btn-action btn-delete" onclick="updateAptStatus('${a.id}', 'Cancelled')">Cancel</button>` : 
                    `<span style="color:#94a3b8; font-size:12px;">${a.status === 'Cancelled' ? 'Cancelled' : 'Restricted'}</span>`
                }
            </td>
        </tr>
    `}).join('') || '<tr><td colspan="6" style="text-align:center;">No records found.</td></tr>';
}

function showAdminAlert(title, message, isError = false) {
    document.getElementById('adminAlertTitle').innerText = title;
    document.getElementById('adminAlertMessage').innerHTML = message;
    
    const iconContainer = document.getElementById('adminAlertIcon');
    if (isError) {
        iconContainer.style.color = '#ef4444';
        iconContainer.innerHTML = '<i data-lucide="alert-circle" style="width: 32px; height: 32px;"></i>';
    } else {
        iconContainer.style.color = 'var(--brand-blue)';
        iconContainer.innerHTML = '<i data-lucide="check-circle" style="width: 32px; height: 32px;"></i>';
    }
    
    document.getElementById('adminAlertModal').classList.add('active');
    if (window.lucide) lucide.createIcons();
}

async function toggleDoctorVerify(id, current) {
    try {
        const res = await adminFetch(`/api/admin/doctors/${id}/verify`, {
            method: 'PATCH',
            body: JSON.stringify({ verified: !current })
        });
        const data = await res.json();
        if (data.success) { 
            showAdminAlert("Success", data.message); 
            fetchUsers(); 
        } else {
            showAdminAlert("Error", data.error || "Verification failed. Ensure is_verified column exists.", true);
        }
    } catch (e) { 
        showAdminAlert("System Error", "Verification toggle failed due to a network or server error.", true); 
    }
}

async function fetchUsers() {
    try {
        const res = await fetch('/api/admin/users');
        const data = await res.json();
        if (data.success) {
            allUsers = data.users;
            renderUsers();
            renderDoctors();
        }
    } catch (e) { console.error("Failed to load users", e); }
}

function renderUsers() {
    const filter = document.getElementById('userRoleFilter').value;
    const tbody = document.getElementById('userTableBody');
    
    // Filter out doctors, only show patient or admin based on filter
    let filtered = allUsers.filter(u => u.role !== 'doctor');
    if (filter && filter !== 'all') {
        filtered = filtered.filter(u => u.role === filter);
    }

    const searchQuery = document.getElementById('userSearchInput').value.toLowerCase();
    if (searchQuery) {
        filtered = filtered.filter(u => 
            (u.full_name && u.full_name.toLowerCase().includes(searchQuery)) ||
            (u.email && u.email.toLowerCase().includes(searchQuery))
        );
    }
    
    tbody.innerHTML = filtered.map(user => {
        const userJson = JSON.stringify(user).replace(/'/g, "&apos;");
        return `
        <tr>
            <td style="font-weight:700;">${user.full_name || 'N/A'}</td>
            <td>${user.email}</td>
            <td><span class="badge badge-${user.role}">${user.role}</span></td>
            <td style="color:#64748b;">${user.created_at ? new Date(user.created_at).toLocaleDateString() : 'N/A'}</td>
            <td>
                <button class="btn-action" style="background:#e0f2fe; color:#0369a1; border:1px solid #bae6fd; margin-right:5px;" onclick='openEditUserModal(${userJson})'>Edit</button>
                <button class="btn-action btn-delete" onclick="deleteUser('${user.id}', '${user.full_name || user.email}')">Delete</button>
            </td>
        </tr>
    `}).join('') || '<tr><td colspan="5" style="text-align:center;">No users found.</td></tr>';
}

function renderDoctors() {
    const tbody = document.getElementById('doctorTableBody');
    
    let filtered = allUsers.filter(u => u.role === 'doctor');

    const searchQuery = document.getElementById('doctorSearchInput').value.toLowerCase();
    if (searchQuery) {
        filtered = filtered.filter(u => 
            (u.full_name && u.full_name.toLowerCase().includes(searchQuery)) ||
            (u.email && u.email.toLowerCase().includes(searchQuery))
        );
    }
    
    tbody.innerHTML = filtered.map(user => {
        const userJson = JSON.stringify(user).replace(/'/g, "&apos;");
        return `
        <tr>
            <td style="font-weight:700;">${user.full_name || 'N/A'}</td>
            <td>${user.email}</td>
            <td><span class="badge badge-${user.role}">${user.role}</span></td>
            <td>
                <span class="badge ${user.is_verified ? 'badge-verified' : 'badge-unverified'}" style="cursor:pointer;" onclick="toggleDoctorVerify('${user.id}', ${user.is_verified})">
                    ${user.is_verified ? 'Verified ✓' : 'Unverified ×'}
                </span>
            </td>
            <td style="color:#64748b;">${user.created_at ? new Date(user.created_at).toLocaleDateString() : 'N/A'}</td>
            <td>
                <button class="btn-action" style="background:#e0f2fe; color:#0369a1; border:1px solid #bae6fd; margin-right:5px;" onclick='openEditUserModal(${userJson})'>Edit</button>
                <button class="btn-action btn-delete" onclick="deleteUser('${user.id}', '${user.full_name || user.email}')">Delete</button>
            </td>
        </tr>
    `}).join('') || '<tr><td colspan="6" style="text-align:center;">No doctors found.</td></tr>';
}

async function fetchRecentActivity() {
    try {
        // Fetch appointments with patient and doctor names
        const res = await fetch('/api/admin/recent-appointments');
        const data = await res.json();
        if (data.success) {
            const container = document.getElementById('recentActivityList');
            container.innerHTML = data.appointments.map(apt => `
                <div class="stat-card activity-card">
                    <div style="width: 42px; height: 42px; border-radius: 50%; background: #e0f2fe; color: #0369a1; display: flex; align-items: center; justify-content: center; font-weight: 800; font-size: 16px; flex-shrink: 0;">
                        ${(apt.patient_name || 'U').charAt(0).toUpperCase()}
                    </div>
                    <div style="flex: 1;">
                        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 5px;">
                            <span style="font-weight: 800; color: var(--text-main); font-size: 15px;">${apt.patient_name || 'N/A'}</span>
                            <span style="font-size: 12px; color: var(--text-muted); font-weight: 600; display: flex; align-items: center; gap: 4px;">
                                <i data-lucide="clock" style="width: 14px; height: 14px;"></i> ${new Date(apt.created_at).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'})}
                            </span>
                        </div>
                        <div style="font-size: 13px; color: var(--text-muted);">
                            Scheduled an appointment with <span style="font-weight: 700; color: var(--brand-blue);">Dr. ${apt.doctor_name || 'N/A'}</span>
                            ${apt.purpose ? ` for <span style="font-weight: 600; color: var(--text-main);">${apt.purpose}</span>` : ''}
                        </div>
                    </div>
                </div>
            `).join('') || '<p>No recent activity.</p>';
            if (window.lucide) {
                setTimeout(() => lucide.createIcons(), 0);
            }
        }
    } catch (e) { console.error("Failed to load activity", e); }
}

async function fetchSpecialties() {
    const res = await fetch('/api/admin/specialties');
    const data = await res.json();
    if (data.success) {
        document.getElementById('specialtyList').innerHTML = data.specialties.map(s => `
            <div class="spec-card" style="opacity: ${s.is_active ? '1' : '0.7'};">
                <div style="display: flex; align-items: center; gap: 15px;">
                    <div style="width: 44px; height: 44px; background: #f1f5f9; border-radius: 14px; display: flex; align-items: center; justify-content: center; color: var(--brand-blue); border: 1px solid #e2e8f0;">
                        <i data-lucide="${s.icon || 'activity'}" style="width: 22px; height: 22px;"></i>
                    </div>
                    <div>
                        <h4>${s.name}</h4>
                        <p style="font-size: 11px; color: ${s.is_active ? '#10b981' : '#64748b'}; font-weight: 700; margin-top: 2px;">
                            ${s.is_active ? 'ACTIVE' : 'INACTIVE'}
                        </p>
                    </div>
                </div>
                <div style="display: flex; gap: 12px; align-items: center;">
                    <label class="toggle-switch">
                        <input type="checkbox" ${s.is_active ? 'checked' : ''} onchange="toggleSpecialtyActive('${s.id}', ${s.is_active})">
                        <span class="slider"></span>
                    </label>
                    <button class="btn-action btn-delete" onclick="deleteSpecialty('${s.id}')" title="Delete Specialty">
                        <i data-lucide="trash-2" style="width: 18px; height: 18px;"></i>
                    </button>
                </div>
            </div>
        `).join('');
        if (window.lucide) lucide.createIcons();
    }
}

async function addSpecialty() {
    const name = document.getElementById('newSpecName').value.trim();
    if (!name) return;

    // Automatic Icon Mapping
    const iconMap = {
        'cardio': 'heart',
        'heart': 'heart',
        'pedia': 'baby',
        'child': 'baby',
        'baby': 'baby',
        'neuro': 'brain',
        'brain': 'brain',
        'psych': 'brain',
        'mental': 'brain',
        'derma': 'sparkles',
        'skin': 'sparkles',
        'ortho': 'bone',
        'bone': 'bone',
        'joint': 'bone',
        'gynac': 'heart',
        'female': 'heart',
        'women': 'heart',
        'eye': 'eye',
        'ophth': 'eye',
        'ent': 'ear',
        'ear': 'ear',
        'nose': 'ear',
        'throat': 'ear',
        'dental': 'smile',
        'teeth': 'smile',
        'dentist': 'smile',
        'surge': 'microscope',
        'operat': 'microscope',
        'onco': 'flask-conical',
        'cancer': 'flask-conical',
        'radio': 'scan',
        'scan': 'scan',
        'x-ray': 'scan',
        'urology': 'droplet',
        'nephro': 'droplet',
        'kidney': 'droplet',
        'blood': 'droplet',
        'pulmo': 'wind',
        'lung': 'wind',
        'breath': 'wind',
        'emergency': 'siren',
        'ambulance': 'siren',
        'urgent': 'siren',
        'physician': 'stethoscope',
        'general': 'stethoscope',
        'medicine': 'stethoscope',
        'family': 'home',
        'gastro': 'activity'
    };

    let icon = 'activity'; // Default
    const lowerName = name.toLowerCase();
    for (const [key, value] of Object.entries(iconMap)) {
        if (lowerName.includes(key)) {
            icon = value;
            break;
        }
    }

    try {
        const res = await adminFetch('/api/admin/specialties', {
            method: 'POST',
            body: JSON.stringify({ name, icon })
        });
        const result = await res.json();
        if (result.success) {
            document.getElementById('newSpecName').value = '';
            fetchSpecialties();
        } else {
            showAdminAlert("Error", "Failed to add specialty: " + result.error, true);
        }
    } catch (e) { showAdminAlert("Error", "Network error adding specialty.", true); }
}

async function toggleSpecialtyActive(id, currentStatus) {
    try {
        const res = await adminFetch(`/api/admin/specialties/${id}/toggle`, {
            method: 'PATCH',
            body: JSON.stringify({ is_active: !currentStatus })
        });
        const data = await res.json();
        if (data.success) {
            fetchSpecialties();
        } else {
            showAdminAlert("Error", "Failed to toggle status: " + data.error, true);
        }
    } catch (e) { showAdminAlert("Error", "Network error.", true); }
}

async function deleteSpecialty(id) {
    if (!confirm("Delete specialty?")) return;
    try {
        const res = await fetch(`/api/admin/specialties/${id}`, { method: 'DELETE' });
        const result = await res.json();
        if (result.success) fetchSpecialties();
    } catch (e) { console.error("Delete failed", e); }
}

async function fetchMessages() {
    const res = await fetch('/api/admin/messages');
    const data = await res.json();
    if (data.success) {
        document.getElementById('messageTableBody').innerHTML = data.messages.map(m => `
            <tr>
                <td>
                    <div style="font-weight: 800; color: var(--text-main);">${m.name}</div>
                    <div style="font-size: 11px; color: var(--text-muted);">${m.email}</div>
                </td>
                <td style="font-weight: 600;">${m.subject}</td>
                <td style="max-width:250px; font-size:12px; color: var(--text-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                    ${m.message}
                </td>
                <td style="font-size: 12px; color: var(--text-muted);">${new Date(m.created_at).toLocaleDateString()}</td>
                <td>
                    <div style="display: flex; gap: 8px;">
                        <button class="btn-action" style="background: #e0f2fe; color: #0369a1;" onclick="viewMessage('${encodeURIComponent(JSON.stringify(m))}')" title="View Message">
                            <i data-lucide="eye" style="width: 16px; height: 16px;"></i>
                        </button>
                        <a href="mailto:${m.email}?subject=Re: ${m.subject}" class="btn-action" style="background: #dcfce7; color: #166534;" title="Reply via Email">
                            <i data-lucide="mail" style="width: 16px; height: 16px;"></i>
                        </a>
                        <button class="btn-action btn-delete" onclick="deleteMessage('${m.id}')" title="Archive Message">
                            <i data-lucide="archive" style="width: 16px; height: 16px;"></i>
                        </button>
                    </div>
                </td>
            </tr>
        `).join('') || '<tr><td colspan="5" style="text-align:center; padding: 40px; color: var(--text-muted);">No inquiries yet.</td></tr>';
        if (window.lucide) lucide.createIcons();
    }
}

function viewMessage(dataStr) {
    const m = JSON.parse(decodeURIComponent(dataStr));
    showAdminAlert("Message Detail", `
        <div style="text-align: left; padding: 10px;">
            <div style="margin-bottom: 15px; padding-bottom: 10px; border-bottom: 1px solid #e2e8f0;">
                <div style="font-size: 18px; font-weight: 800; color: var(--text-main); margin-bottom: 4px;">${m.subject}</div>
                <div style="font-weight: 600; color: var(--brand-blue);">${m.name}</div>
                <div style="font-size: 12px; color: var(--text-muted);">${m.email}</div>
                <div style="font-size: 11px; color: var(--text-muted); margin-top: 5px;">${new Date(m.created_at).toLocaleString()}</div>
            </div>
            <div style="font-size: 14px; line-height: 1.6; color: var(--text-main); white-space: pre-wrap; background: #f8fafc; padding: 15px; border-radius: 12px;">${m.message}</div>
        </div>
    `, false);
}

async function deleteMessage(id) {
    if (!confirm("Remove this message permanently?")) return;
    await adminFetch(`/api/admin/messages/${id}`, { method: 'DELETE' });
    fetchMessages();
    fetchAuditLogs();
}

async function fetchReviews() {
    const res = await fetch('/api/admin/reviews');
    const data = await res.json();
    if (data.success) {
        document.getElementById('reviewTableBody').innerHTML = data.reviews.map(r => `
            <tr>
                <td>
                    <div style="font-weight: 800; color: var(--text-main);">${r.patient_profiles?.full_name || 'Anonymous'}</div>
                    <div style="font-size: 11px; color: var(--brand-blue); font-weight: 600;">to Dr. ${r.doctor_name || 'N/A'}</div>
                </td>
                <td>
                    <div style="color: #FFD700; font-size: 14px; margin-bottom: 5px;">
                        ${'★'.repeat(r.rating)}${'☆'.repeat(5-r.rating)}
                    </div>
                    <div style="font-size: 13px; line-height: 1.5; color: var(--text-main); margin-bottom: 8px;">
                        ${r.comment || '<span style="color:var(--text-muted); font-style:italic;">No comment provided.</span>'}
                    </div>
                    <div style="display: flex; gap: 6px; flex-wrap: wrap;">
                        ${(r.tags || []).map(t => `
                            <span style="font-size: 10px; background: #EAF4FF; color: var(--brand-blue); padding: 3px 10px; border-radius: 6px; font-weight: 800; border: 1px solid rgba(22,103,194,0.1);">
                                ${t}
                            </span>
                        `).join('')}
                    </div>
                </td>
                <td style="font-size: 12px; color: var(--text-muted); font-weight: 600;">
                    ${new Date(r.created_at).toLocaleDateString()}
                </td>
                <td>
                    <button class="btn-action btn-delete" onclick="deleteFeedback('${r.id}')">Remove</button>
                </td>
            </tr>
        `).join('');
    }
}

async function deleteFeedback(id) {
    if (!confirm("Permanently remove this feedback?")) return;
    try {
        const res = await adminFetch(`/api/admin/reviews/${id}`, { method: 'DELETE' });
        const result = await res.json();
        if (result.success) {
            fetchReviews();
            fetchAuditLogs(); // Refresh logs after action
        }
    } catch (e) { alert("Network error deleting feedback."); }
}

async function toggleReviewStatus(id, hide) {
    await adminFetch(`/api/admin/reviews/${id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ is_hidden: hide })
    });
    fetchReviews();
    fetchAuditLogs();
}

async function fetchHealth() {
    const res = await fetch('/api/admin/health');
    const data = await res.json();
    if (data.success) {
        const h = data.health;
        const items = document.querySelectorAll('.health-item');
        
        const updateItem = (index, status) => {
            const dot = items[index].querySelector('.health-status');
            dot.className = `health-status ${status === 'Operational' || status === true ? 'status-online' : 'status-offline'}`;
            items[index].innerHTML = `${dot.outerHTML} ${items[index].innerText.split(':')[0]}: ${status === true ? 'Active' : status}`;
        };

        updateItem(0, h.database);
        updateItem(1, h.email_server);
        updateItem(2, h.whatsapp_api);
        updateItem(3, h.gemini_ai);
        
        renderRequestCharts();
    }
}

function renderRequestCharts() {
    const chartConfigs = [
        { id: 'chart-db', data: [12, 19, 3, 5, 2, 3, 9, 15, 2, 6, 8, 12, 5, 9, 22, 7, 4, 11, 2, 5] },
        { id: 'chart-auth', data: [2, 3, 0, 1, 0, 0, 4, 2, 1, 0, 0, 5, 1, 0, 0, 8, 0, 0, 1, 2] },
        { id: 'chart-storage', data: [0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 5, 0, 0, 0, 0, 0, 0, 0] },
        { id: 'chart-realtime', data: [5, 2, 0, 4, 3, 5, 0, 0, 0, 0, 0, 0, 8, 0, 0, 3, 0, 0, 2, 1] }
    ];

    chartConfigs.forEach(cfg => {
        const ctx = document.getElementById(cfg.id).getContext('2d');
        if (window[cfg.id + 'Chart']) window[cfg.id + 'Chart'].destroy();
        
        window[cfg.id + 'Chart'] = new Chart(ctx, {
            type: 'bar',
            data: {
                labels: cfg.data.map((_, i) => i),
                datasets: [{
                    data: cfg.data,
                    backgroundColor: '#10b981',
                    borderRadius: 4,
                    barThickness: 4
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: { legend: { display: false }, tooltip: { enabled: false } },
                scales: {
                    x: { display: false },
                    y: { display: false }
                }
            }
        });
    });
}

async function fetchAuditLogs() {
    const res = await fetch('/api/admin/audit-logs');
    const data = await res.json();
    if (data.success) {
        document.getElementById('auditTableBody').innerHTML = data.logs.map(l => {
            const icon = getActionIcon(l.action);
            return `
            <tr style="transition: 0.3s; border-bottom: 1px solid #f1f5f9;">
                <td style="padding: 15px 20px;">
                    <div style="display: flex; align-items: center; gap: 12px;">
                        <div style="width: 32px; height: 32px; background: #f8fafc; border-radius: 8px; display: flex; align-items: center; justify-content: center; color: #64748b; border: 1px solid #e2e8f0;">
                            <i data-lucide="user-shield" style="width: 16px; height: 16px;"></i>
                        </div>
                        <div>
                            <div style="font-weight:700; color:var(--text-main); font-size: 13px;">${l.admin_email || 'System'}</div>
                            <div style="font-size:10px; color:var(--text-muted); font-family: monospace;">${l.id.substring(0,8)}</div>
                        </div>
                    </div>
                </td>
                <td style="padding: 15px 10px;">
                    <div style="display: flex; align-items: center; gap: 8px; background: ${getActionColor(l.action)}15; color: ${getActionColor(l.action)}; padding: 6px 12px; border-radius: 20px; font-size: 11px; font-weight: 800; width: fit-content; border: 1px solid ${getActionColor(l.action)}30;">
                        <i data-lucide="${icon}" style="width: 12px; height: 12px;"></i>
                        ${l.action}
                    </div>
                </td>
                <td style="padding: 15px 10px;">
                    <div style="font-size: 12px; font-weight: 600; color: #334155; max-width: 200px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;" title="${l.target}">
                        ${l.target || 'N/A'}
                    </div>
                </td>
                <td style="padding: 15px 10px;">
                    <div style="font-size: 11px; color: #64748b; font-family: 'JetBrains Mono', monospace; background: #f8fafc; padding: 6px 10px; border-radius: 6px; border: 1px solid #e2e8f0; max-width: 250px; cursor: help;" title='${JSON.stringify(l.details, null, 2)}'>
                        { status: "Success" }
                    </div>
                </td>
                <td style="padding: 15px 10px; text-align: right;">
                    <div style="font-size: 12px; color: var(--text-main); font-weight: 700;">${new Date(l.created_at).toLocaleDateString()}</div>
                    <div style="font-size: 10px; color: var(--text-muted); font-weight: 500;">${new Date(l.created_at).toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'})}</div>
                </td>
            </tr>
        `}).join('');
        if (window.lucide) lucide.createIcons();
    }
}

function getActionIcon(action) {
    if (action.includes('DELETE')) return 'trash-2';
    if (action.includes('UPDATE')) return 'edit-3';
    if (action.includes('CREATE')) return 'plus-circle';
    if (action.includes('STATUS')) return 'activity';
    return 'shield-alert';
}

function getActionColor(action) {
    if (action.includes('DELETE')) return '#ef4444';
    if (action.includes('UPDATE')) return '#f59e0b';
    if (action.includes('CREATE')) return '#10b981';
    if (action.includes('STATUS')) return '#6366f1';
    return '#64748b';
}

async function updateAptStatus(id, status) {
    if(!confirm(`Set status to ${status}?`)) return;
    await adminFetch(`/api/appointments/${id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status })
    });
    fetchAppointments();
    fetchAuditLogs();
}

async function deleteUser(userId, userName) {
    if (!confirm(`Are you sure you want to delete user "${userName}" (ID: ${userId})? This action is irreversible and will remove all their data.`)) {
        return;
    }
    try {
        const res = await adminFetch(`/api/admin/users/${userId}`, { method: 'DELETE' });
        const data = await res.json();
        if (data.success) { alert(data.message); fetchUsers(); fetchAuditLogs(); }
        else { alert('Error deleting user: ' + data.error); }
    } catch (e) { alert('Network error: ' + e.message); }
}

async function toggleMaintenanceMode() {
    currentMaintenanceMode = !currentMaintenanceMode;
    const btn = document.getElementById('maintenanceModeBtn');
    btn.innerText = currentMaintenanceMode ? 'Disable Maintenance Mode' : 'Enable Maintenance Mode';
    btn.classList.toggle('btn-primary', !currentMaintenanceMode);
    btn.classList.toggle('btn-secondary', currentMaintenanceMode);

    try {
        const res = await adminFetch('/api/admin/maintenance', {
            method: 'POST',
            body: JSON.stringify({ enable: currentMaintenanceMode })
        });
        const data = await res.json();
        if (data.success) {
            alert(data.message);
            fetchAuditLogs();
        } else {
            alert('Error toggling maintenance mode: ' + data.error);
            currentMaintenanceMode = !currentMaintenanceMode; // Revert state on error
        }
    } catch (e) {
        alert('Network error: ' + e.message);
        currentMaintenanceMode = !currentMaintenanceMode; // Revert state on error
    }
}

// --- EDIT USER MODAL ---
let editingUser = null;

function openEditUserModal(user) {
    editingUser = user;
    document.getElementById('editModalTitle').innerText = `Edit ${user.full_name || user.email}`;
    document.getElementById('editFullName').value = user.full_name || '';
    document.getElementById('editEmail').value = user.email || '';
    document.getElementById('editPhoneNumber').value = user.phone_number || '';
    document.getElementById('editDOB').value = user.dob ? user.dob.split('T')[0] : ''; 
    document.getElementById('editBloodGroup').value = user.blood_group || 'Unknown';

    document.getElementById('editStep1').style.display = 'block';
    document.getElementById('editDoctorFields').style.display = 'none';

    if (user.role === 'doctor') {
        document.getElementById('nextStepBtn').style.display = 'inline-flex';
        document.getElementById('saveUserChangesBtn1').style.display = 'none';
        
        document.getElementById('editGender').value = user.gender || 'Male';
        document.getElementById('editSpecialty').value = user.specialty || '';
        document.getElementById('editMedicalCouncil').value = user.state_medical_council || '';
        document.getElementById('editRegistrationNumber').value = user.registration_number || '';
        document.getElementById('editYearOfRegistration').value = user.year_of_registration || '';
        document.getElementById('editClinicName').value = user.clinic_name || '';
        document.getElementById('editClinicAddress').value = user.clinic_address || '';
        document.getElementById('editPinCode').value = user.pin_code || '';
    } else {
        document.getElementById('nextStepBtn').style.display = 'none';
        document.getElementById('saveUserChangesBtn1').style.display = 'inline-flex';
    }

    document.getElementById('editUserModal').classList.add('active');
}

function nextEditStep() {
    document.getElementById('editStep1').style.display = 'none';
    document.getElementById('editDoctorFields').style.display = 'block';
}

function prevEditStep() {
    document.getElementById('editDoctorFields').style.display = 'none';
    document.getElementById('editStep1').style.display = 'block';
}

function closeEditUserModal() {
    document.getElementById('editUserModal').classList.remove('active');
    editingUser = null;
}

function downloadUserCSV() {
    if (allUsers.filter(u => u.role !== 'doctor').length === 0) {
        alert("No users available to export.");
        return;
    }
    window.currentCSVExport = 'user';
    document.getElementById('csvConfirmModal').classList.add('active');
    if (window.lucide) lucide.createIcons();
}

function downloadDoctorCSV() {
    if (allUsers.filter(u => u.role === 'doctor').length === 0) {
        alert("No doctors available to export.");
        return;
    }
    window.currentCSVExport = 'doctor';
    document.getElementById('csvConfirmModal').classList.add('active');
    if (window.lucide) lucide.createIcons();
}

function closeCSVConfirm() {
    document.getElementById('csvConfirmModal').classList.remove('active');
}

function executeCSVDownload() {
    closeCSVConfirm();
    
    let targetUsers = [];
    let fileName = '';
    
    if (window.currentCSVExport === 'doctor') {
        targetUsers = allUsers.filter(u => u.role === 'doctor');
        fileName = `DocSlot_Doctors_${new Date().toISOString().split('T')[0]}.csv`;
    } else {
        targetUsers = allUsers.filter(u => u.role !== 'doctor');
        fileName = `DocSlot_Users_${new Date().toISOString().split('T')[0]}.csv`;
    }
    
    // Define CSV Headers
    const headers = ["Full Name", "Email", "Role", "Phone Number", "DOB", "Blood Group", "Joined Date"];
    if (window.currentCSVExport === 'doctor') {
        headers.splice(3, 0, "Is Verified");
    }
    
    // Helper to escape commas and quotes in values
    const escapeCSV = (val) => {
        if (val === null || val === undefined) return "";
        const str = String(val).replace(/"/g, '""');
        return `"${str}"`;
    };

    const csvRows = [headers.join(",")];

    targetUsers.forEach(user => {
        const row = [
            escapeCSV(user.full_name),
            escapeCSV(user.email),
            escapeCSV(user.role)
        ];
        if (window.currentCSVExport === 'doctor') {
            row.push(escapeCSV(user.is_verified ? "Yes" : "No"));
        }
        row.push(escapeCSV(user.phone_number));
        row.push(escapeCSV(user.dob ? user.dob.split('T')[0] : "N/A"));
        row.push(escapeCSV(user.blood_group || "N/A"));
        row.push(escapeCSV(user.created_at ? new Date(user.created_at).toLocaleDateString() : "N/A"));
        
        csvRows.push(row.join(","));
    });

    const blob = new Blob([csvRows.join("\n")], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = fileName;
    link.click();
}

async function saveUserChanges() {
    if (!editingUser) return;

    const updatedFields = {
        full_name: document.getElementById('editFullName').value,
        phone_number: document.getElementById('editPhoneNumber').value,
        dob: document.getElementById('editDOB').value || null,
        blood_group: document.getElementById('editBloodGroup').value || null,
    };

    if (editingUser.role === 'doctor') {
        updatedFields.gender = document.getElementById('editGender').value;
        updatedFields.specialty = document.getElementById('editSpecialty').value;
        updatedFields.state_medical_council = document.getElementById('editMedicalCouncil').value;
        updatedFields.registration_number = document.getElementById('editRegistrationNumber').value;
        updatedFields.year_of_registration = document.getElementById('editYearOfRegistration').value;
        updatedFields.clinic_name = document.getElementById('editClinicName').value;
        updatedFields.clinic_address = document.getElementById('editClinicAddress').value;
        updatedFields.pin_code = document.getElementById('editPinCode').value;
    }

    const saveBtn = document.getElementById('saveUserChangesBtn');
    const originalText = saveBtn.innerText;
    saveBtn.innerText = 'Saving...';
    saveBtn.disabled = true;

    try {
        const res = await fetch(`/api/admin/users/${editingUser.id}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(updatedFields)
        });
        const data = await res.json();

        if (data.success) {
            alert('User profile updated successfully!');
            closeEditUserModal();
            fetchUsers(); // Refresh the user list
        } else {
            alert('Error updating user: ' + data.error);
        }
    } catch (e) {
        alert('Network error: ' + e.message);
    } finally {
        saveBtn.innerText = originalText;
        saveBtn.disabled = false;
    }
}

// Security check
document.addEventListener('DOMContentLoaded', () => {
    const profile = JSON.parse(localStorage.getItem('docslot_profile') || '{}');
    if (profile.role !== 'admin') {
        alert("Access Denied: Admin role required.");
        window.location.href = 'index.html';
        return;
    }
    loadStats();
    loadAnalytics();
    fetchUsers();
    fetchRecentActivity();
    fetchReviews(); // Load reviews when the page loads, as it's now the default active tab
    lucide.createIcons();
});

// Close modal on overlay click
// Close modals on overlay click
['editUserModal', 'csvConfirmModal'].forEach(id => {
    const modal = document.getElementById(id);
    if (modal) {
        modal.addEventListener('click', (e) => {
            if (e.target === e.currentTarget) {
                if (id === 'editUserModal') closeEditUserModal();
                else closeCSVConfirm();
            }
        });
    }
});
