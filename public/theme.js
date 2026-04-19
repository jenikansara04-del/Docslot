/**
 * DocSlot - Shared UI Theme Logic
 * Handles global design states, sidebar toggles, and premium visual effects.
 */

document.addEventListener('DOMContentLoaded', () => {
    // Mobile Sidebar Toggle
    const mobileBtn = document.getElementById('mobileMenuBtn');
    const sidebar = document.getElementById('doctorSidebar');
    const overlay = document.getElementById('sidebarOverlay');

    if (mobileBtn && sidebar && overlay) {
        mobileBtn.addEventListener('click', () => {
            sidebar.classList.toggle('open');
            overlay.classList.toggle('active');
        });

        overlay.addEventListener('click', () => {
            sidebar.classList.remove('open');
            overlay.classList.remove('active');
        });
    }

    // Initialize Lucide Icons globally
    if (typeof lucide !== 'undefined') {
        lucide.createIcons();
    }
});

// Toast notification system
function showToast(message, isError = false) {
    const toast = document.getElementById('dashToast') || document.getElementById('rxToast');
    if (!toast) return;
    
    toast.innerText = message;
    toast.style.background = isError ? 'rgba(231, 76, 60, 0.95)' : 'rgba(22, 103, 194, 0.95)';
    toast.style.color = '#fff';
    toast.classList.add('show');
    
    setTimeout(() => {
        toast.classList.remove('show');
    }, 3000);
}
