/**
 * DocSlot - Premium Neumorphic Time Picker
 * Replaces standard HTML time inputs with a visually stunning custom UI.
 */

class PremiumTimePicker {
    constructor(containerId, initialTime = "09:00", onSelect = null) {
        this.container = document.getElementById(containerId);
        this.onSelect = onSelect;
        this.isOpen = false;
        
        // Parse Initial Time
        let [h, m] = initialTime.split(':').map(Number);
        this.selectedHours = h % 12 || 12;
        this.selectedMinutes = Math.floor(m / 5) * 5; // Snap to 5 mins
        this.selectedPeriod = h >= 12 ? "PM" : "AM";

        this.init();
    }

    init() {
        this.container.classList.add('premium-time-container');
        this.container.innerHTML = `
            <div class="time-btn-trigger" id="${this.container.id}-trigger">
                <i data-lucide="clock" style="width:18px;height:18px;"></i>
                <span id="${this.container.id}-display">${this.formatDisplay()}</span>
            </div>
            <div class="premium-time-picker" id="${this.container.id}-picker">
                <div class="tp-grid">
                    <div class="tp-col" id="${this.container.id}-hours"></div>
                    <div class="tp-col" id="${this.container.id}-mins"></div>
                    <div class="tp-col" id="${this.container.id}-period"></div>
                </div>
                <div class="tp-actions">
                    <button class="tp-btn tp-btn-cancel" id="${this.container.id}-cancel">Cancel</button>
                    <button class="tp-btn tp-btn-done" id="${this.container.id}-done">Set Time</button>
                </div>
            </div>
        `;

        this.trigger = document.getElementById(`${this.container.id}-trigger`);
        this.picker = document.getElementById(`${this.container.id}-picker`);
        
        this.trigger.addEventListener('click', () => this.toggle());
        document.getElementById(`${this.container.id}-cancel`).addEventListener('click', () => this.toggle(false));
        document.getElementById(`${this.container.id}-done`).addEventListener('click', () => this.confirm());

        this.renderColumns();
        if (typeof lucide !== 'undefined') lucide.createIcons();
    }

    formatDisplay() {
        const h = this.selectedHours.toString().padStart(2, '0');
        const m = this.selectedMinutes.toString().padStart(2, '0');
        return `${h}:${m} ${this.selectedPeriod}`;
    }

    get24h() {
        let h = this.selectedHours;
        if (this.selectedPeriod === "PM" && h !== 12) h += 12;
        if (this.selectedPeriod === "AM" && h === 12) h = 0;
        return `${h.toString().padStart(2, '0')}:${this.selectedMinutes.toString().padStart(2, '0')}`;
    }

    renderColumns() {
        const hCol = document.getElementById(`${this.container.id}-hours`);
        const mCol = document.getElementById(`${this.container.id}-mins`);
        const pCol = document.getElementById(`${this.container.id}-period`);

        // Hours (1-12)
        hCol.innerHTML = '';
        for (let i = 1; i <= 12; i++) {
            const item = document.createElement('div');
            item.className = `tp-item ${this.selectedHours === i ? 'selected' : ''}`;
            item.innerText = i.toString().padStart(2, '0');
            item.onclick = () => {
                this.selectedHours = i;
                this.renderColumns();
            };
            hCol.appendChild(item);
        }

        // Minutes (0, 5, 10...)
        mCol.innerHTML = '';
        for (let i = 0; i < 60; i += 5) {
            const item = document.createElement('div');
            item.className = `tp-item ${this.selectedMinutes === i ? 'selected' : ''}`;
            item.innerText = i.toString().padStart(2, '0');
            item.onclick = () => {
                this.selectedMinutes = i;
                this.renderColumns();
            };
            mCol.appendChild(item);
        }

        // AM/PM
        pCol.innerHTML = '';
        ["AM", "PM"].forEach(p => {
            const item = document.createElement('div');
            item.className = `tp-item ${this.selectedPeriod === p ? 'selected' : ''}`;
            item.innerText = p;
            item.onclick = () => {
                this.selectedPeriod = p;
                this.renderColumns();
            };
            pCol.appendChild(item);
        });

        // Auto-scroll to selected
        [hCol, mCol, pCol].forEach(col => {
            const sel = col.querySelector('.selected');
            if (sel) col.scrollTop = sel.offsetTop - 80;
        });
    }

    toggle(force = null) {
        this.isOpen = force !== null ? force : !this.isOpen;
        this.picker.classList.toggle('active', this.isOpen);
    }

    confirm() {
        const timeVal = this.get24h();
        document.getElementById(`${this.container.id}-display`).innerText = this.formatDisplay();
        this.toggle(false);
        if (this.onSelect) this.onSelect(timeVal);
    }
}
