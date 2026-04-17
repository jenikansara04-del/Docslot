/**
 * DocBot - Premium AI Health Assistant for DocSlot
 * Integrated Frontend Logic
 */

class DocBot {
    constructor() {
        this.isOpen = false;
        this.history = [];
        this.patientName = 'Patient';
        this.init();
    }

    init() {
        this.injectStyles();
        this.renderUI();
        this.attachEvents();
        this.loadPatientData();
    }

    loadPatientData() {
        const profile = JSON.parse(localStorage.getItem('docslot_profile') || '{}');
        if (profile.full_name) {
            this.patientName = profile.full_name.split(' ')[0];
        }
    }

    injectStyles() {
        const styles = `
            :root {
                --docbot-blue: #1667C2;
                --docbot-bg: rgba(255, 255, 255, 0.85);
                --docbot-shadow: 0 15px 45px rgba(22, 103, 194, 0.25);
            }

            .docbot-fab {
                position: fixed;
                bottom: 30px;
                right: 30px;
                width: 65px;
                height: 65px;
                background: var(--docbot-blue);
                border-radius: 50%;
                display: flex;
                align-items: center;
                justify-content: center;
                cursor: pointer;
                box-shadow: 0 8px 25px rgba(22, 103, 194, 0.4);
                z-index: 10000;
                transition: all 0.4s cubic-bezier(0.175, 0.885, 0.32, 1.275);
            }

            .docbot-fab:hover {
                transform: scale(1.1) rotate(5deg);
                box-shadow: 0 12px 35px rgba(22, 103, 194, 0.5);
            }

            .docbot-fab svg {
                width: 32px;
                height: 32px;
                color: white;
            }

            .docbot-pulse {
                position: absolute;
                width: 100%;
                height: 100%;
                background: var(--docbot-blue);
                border-radius: 50%;
                opacity: 0.6;
                animation: docbot-pulse 2s infinite;
                z-index: -1;
            }

            @keyframes docbot-pulse {
                0% { transform: scale(1); opacity: 0.6; }
                100% { transform: scale(1.6); opacity: 0; }
            }

            .docbot-window {
                position: fixed;
                bottom: 110px;
                right: 30px;
                width: 400px;
                height: 550px;
                background: var(--docbot-bg);
                backdrop-filter: blur(20px);
                border: 1px solid rgba(255, 255, 255, 0.3);
                border-radius: 30px;
                box-shadow: var(--docbot-shadow);
                display: flex;
                flex-direction: column;
                overflow: hidden;
                z-index: 9999;
                opacity: 0;
                transform: translateY(30px) scale(0.95);
                pointer-events: none;
                transition: all 0.4s cubic-bezier(0.165, 0.84, 0.44, 1);
            }

            .docbot-window.open {
                opacity: 1;
                transform: translateY(0) scale(1);
                pointer-events: auto;
            }

            .docbot-header {
                padding: 24px;
                background: linear-gradient(135deg, #1667C2 0%, #0F4F95 100%);
                color: white;
                display: flex;
                align-items: center;
                gap: 15px;
            }

            .docbot-avatar-large {
                width: 45px;
                height: 45px;
                background: rgba(255,255,255,0.2);
                border-radius: 12px;
                display: flex;
                align-items: center;
                justify-content: center;
                font-size: 24px;
            }

            .docbot-header-info h3 { margin: 0; font-size: 18px; font-weight: 800; }
            .docbot-header-info p { margin: 4px 0 0; font-size: 12px; opacity: 0.8; font-weight: 500; }

            .docbot-messages {
                flex: 1;
                padding: 20px;
                overflow-y: auto;
                display: flex;
                flex-direction: column;
                gap: 15px;
                background: rgba(243, 248, 255, 0.4);
            }

            .docbot-msg {
                max-width: 85%;
                padding: 12px 18px;
                border-radius: 20px;
                font-size: 14px;
                line-height: 1.5;
                position: relative;
                animation: docbot-slide-up 0.3s ease;
            }

            @keyframes docbot-slide-up {
                from { opacity: 0; transform: translateY(10px); }
                to { opacity: 1; transform: translateY(0); }
            }

            .docbot-msg.ai {
                align-self: flex-start;
                background: white;
                color: var(--text-main);
                border-bottom-left-radius: 4px;
                box-shadow: 0 4px 12px rgba(0,0,0,0.05);
            }

            .docbot-msg.user {
                align-self: flex-end;
                background: var(--docbot-blue);
                color: white;
                border-bottom-right-radius: 4px;
                box-shadow: 0 4px 15px rgba(22, 103, 194, 0.2);
            }

            .docbot-input-area {
                padding: 20px;
                background: white;
                display: flex;
                gap: 10px;
                border-top: 1px solid rgba(0,0,0,0.05);
            }

            .docbot-input {
                flex: 1;
                padding: 12px 18px;
                border: 1.5px solid rgba(22, 103, 194, 0.1);
                border-radius: 15px;
                font-family: inherit;
                font-size: 14px;
                outline: none;
                transition: 0.2s;
            }

            .docbot-input:focus {
                border-color: var(--docbot-blue);
                box-shadow: 0 0 0 4px rgba(22, 103, 194, 0.05);
            }

            .docbot-send {
                width: 45px;
                height: 45px;
                background: var(--docbot-blue);
                border: none;
                border-radius: 12px;
                color: white;
                cursor: pointer;
                display: flex;
                align-items: center;
                justify-content: center;
                transition: 0.2s;
            }

            .docbot-send:hover { opacity: 0.9; transform: scale(1.05); }

            .docbot-typing {
                display: flex;
                gap: 4px;
                padding: 12px 18px;
                background: white;
                border-radius: 20px;
                width: fit-content;
                box-shadow: 0 4px 12px rgba(0,0,0,0.05);
            }

            .docbot-dot {
                width: 6px;
                height: 6px;
                background: #cbd5e0;
                border-radius: 50%;
                animation: docbot-bounce 1.4s infinite ease-in-out both;
            }

            .docbot-dot:nth-child(1) { animation-delay: -0.32s; }
            .docbot-dot:nth-child(2) { animation-delay: -0.16s; }

            @keyframes docbot-bounce {
                0%, 80%, 100% { transform: scale(0); }
                40% { transform: scale(1.0); }
            }

            .docbot-quick-prompts {
                display: flex;
                gap: 8px;
                padding: 0 20px 15px;
                overflow-x: auto;
                background: rgba(243, 248, 255, 0.4);
            }

            .docbot-prompt {
                padding: 8px 15px;
                background: white;
                border: 1px solid rgba(22, 103, 194, 0.15);
                border-radius: 12px;
                font-size: 12px;
                font-weight: 600;
                color: var(--docbot-blue);
                cursor: pointer;
                white-space: nowrap;
                transition: 0.2s;
            }

            .docbot-prompt:hover {
                background: var(--docbot-blue);
                color: white;
            }
        `;
        const styleSheet = document.createElement("style");
        styleSheet.innerText = styles;
        document.head.appendChild(styleSheet);
    }

    renderUI() {
        const fab = document.createElement('div');
        fab.className = 'docbot-fab';
        fab.id = 'docbotFab';
        fab.innerHTML = `
            <div class="docbot-pulse"></div>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path></svg>
        `;

        const window = document.createElement('div');
        window.className = 'docbot-window';
        window.id = 'docbotWindow';
        window.innerHTML = `
            <div class="docbot-header">
                <div class="docbot-avatar-large">🤖</div>
                <div class="docbot-header-info">
                    <h3>DocBot AI</h3>
                    <p>Live Health Assistant</p>
                </div>
            </div>
            <div class="docbot-messages" id="docbotMessages">
                <div class="docbot-msg ai">
                    Hello! I'm <b>DocBot</b>, your DocSlot AI Health Assistant. How can I help you today?
                </div>
            </div>
            <div class="docbot-quick-prompts">
                <div class="docbot-prompt" onclick="window.docbot.sendPrompt('I want to check my symptoms')">🌡️ Symptom Checker</div>
                <div class="docbot-prompt" onclick="window.docbot.sendPrompt('Explain my lab reports')">📋 Lab Analyst</div>
                <div class="docbot-prompt" onclick="window.docbot.sendPrompt('How does DocSlot work? (FAQ)')">❓ Platform Help</div>
            </div>
            <div class="docbot-input-area">
                <input type="text" class="docbot-input" id="docbotInput" placeholder="Type a message...">
                <button class="docbot-send" id="docbotSend">
                    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><line x1="22" y1="2" x2="11" y2="13"></line><polygon points="22 2 15 22 11 13 2 9 22 2"></polygon></svg>
                </button>
            </div>
        `;

        document.body.appendChild(fab);
        document.body.appendChild(window);
    }

    attachEvents() {
        const fab = document.getElementById('docbotFab');
        const win = document.getElementById('docbotWindow');
        const input = document.getElementById('docbotInput');
        const sendBtn = document.getElementById('docbotSend');

        fab.onclick = () => {
            this.isOpen = !this.isOpen;
            win.classList.toggle('open', this.isOpen);
            if (this.isOpen) input.focus();
        };

        sendBtn.onclick = () => this.handleSend();
        input.onkeypress = (e) => { if (e.key === 'Enter') this.handleSend(); };
    }

    async handleSend() {
        const input = document.getElementById('docbotInput');
        const text = input.value.trim();
        if (!text) return;

        input.value = '';
        this.addMessage(text, 'user');
        
        // Show typing indicator
        const typingId = this.showTyping();

        try {
            const response = await fetch('/api/ai/chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    message: text,
                    patientName: this.patientName,
                    history: this.history
                })
            });
            const result = await response.json();
            
            this.removeTyping(typingId);
            if (result.success) {
                this.addMessage(result.message, 'ai');
                this.history.push({ role: 'user', parts: [{ text }] });
                this.history.push({ role: 'model', parts: [{ text: result.message }] });
            } else {
                this.addMessage("Sorry, I'm having trouble connecting to my medical database. Please try again later.", 'ai');
            }
        } catch (err) {
            this.removeTyping(typingId);
            this.addMessage("I'm feeling a bit disconnected. Please check your internet and try again.", 'ai');
        }
    }

    sendPrompt(text) {
        document.getElementById('docbotInput').value = text;
        this.handleSend();
    }

    addMessage(text, role) {
        const container = document.getElementById('docbotMessages');
        const msg = document.createElement('div');
        msg.className = `docbot-msg ${role}`;
        
        // Convert Markdown-like syntax (bold and lists) to HTML
        let html = text.replace(/\*\*(.*?)\*\*/g, '<b>$1</b>');
        html = html.replace(/\*(.*?)\*/g, '<i>$1</i>');
        html = html.replace(/\n/g, '<br>');
        
        msg.innerHTML = html;
        container.appendChild(msg);
        container.scrollTop = container.scrollHeight;
    }

    showTyping() {
        const id = 'typing-' + Date.now();
        const container = document.getElementById('docbotMessages');
        const typing = document.createElement('div');
        typing.className = 'docbot-typing';
        typing.id = id;
        typing.innerHTML = '<div class="docbot-dot"></div><div class="docbot-dot"></div><div class="docbot-dot"></div>';
        container.appendChild(typing);
        container.scrollTop = container.scrollHeight;
        return id;
    }

    removeTyping(id) {
        const el = document.getElementById(id);
        if (el) el.remove();
    }
}

// Initialize DocBot
document.addEventListener('DOMContentLoaded', () => {
    window.docbot = new DocBot();
});
