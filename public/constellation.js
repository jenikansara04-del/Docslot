/**
 * DocSlot Interactive Symptom Constellation Graph
 * Renders an interactive physics-based node graph mapping symptoms to specialists.
 */

document.addEventListener('DOMContentLoaded', () => {
    const canvas = document.getElementById('constellationCanvas');
    if (!canvas) return;

    const ctx = canvas.getContext('2d');
    let width, height;

    function resize() {
        width = canvas.parentElement.clientWidth;
        height = canvas.parentElement.clientHeight;
        canvas.width = width;
        canvas.height = height;
    }

    window.addEventListener('resize', resize);
    resize();

    // Theming Colors (Mint/Teal matching the site)
    const colorTeal = '#1667C2';
    const colorGreen = '#34A853';
    const colorTextMain = '#102A48';
    const colorTextSoft = '#5A7DAF';
    const colorLine = 'rgba(22, 103, 194, 0.15)';
    const colorLineHighlight = 'rgba(52, 168, 83, 0.6)';

    // Data Structure
    const nodes = [
        // Specialists (Centers of gravity)
        { id: 'Cardiologist', type: 'specialist', x: width*0.2, y: height*0.3, radius: 45, color: colorTeal },
        { id: 'Neurologist', type: 'specialist', x: width*0.8, y: height*0.25, radius: 45, color: colorTeal },
        { id: 'Orthopedist', type: 'specialist', x: width*0.7, y: height*0.75, radius: 45, color: colorTeal },
        { id: 'Pediatrician', type: 'specialist', x: width*0.3, y: height*0.8, radius: 45, color: colorTeal },
        { id: 'General', type: 'specialist', x: width*0.5, y: height*0.5, radius: 55, color: colorGreen },

        // Symptoms
        { id: 'Chest Pain', type: 'symptom', targets: ['Cardiologist', 'General'] },
        { id: 'Palpitations', type: 'symptom', targets: ['Cardiologist'] },
        { id: 'Headache', type: 'symptom', targets: ['Neurologist', 'General'] },
        { id: 'Dizziness', type: 'symptom', targets: ['Neurologist', 'Cardiologist'] },
        { id: 'Back Pain', type: 'symptom', targets: ['Orthopedist', 'General'] },
        { id: 'Joint Ache', type: 'symptom', targets: ['Orthopedist'] },
        { id: 'Fever', type: 'symptom', targets: ['General', 'Pediatrician'] },
        { id: 'Cough', type: 'symptom', targets: ['General', 'Pediatrician'] },
        { id: 'Child Rash', type: 'symptom', targets: ['Pediatrician'] },
    ];

    // Initialize symptom positions randomly around their targets
    nodes.forEach(node => {
        if (node.type === 'symptom') {
            node.x = width/2 + (Math.random() - 0.5) * width * 0.8;
            node.y = height/2 + (Math.random() - 0.5) * height * 0.8;
            node.radius = 15;
            node.color = '#ffffff';
            node.vx = 0;
            node.vy = 0;
        } else {
            node.vx = 0;
            node.vy = 0;
        }
    });

    let draggedNode = null;
    let hoveredNode = null;

    // Interaction handlers
    canvas.addEventListener('mousedown', (e) => {
        const rect = canvas.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;

        for (let i = nodes.length - 1; i >= 0; i--) {
            const node = nodes[i];
            const dx = mx - node.x;
            const dy = my - node.y;
            if (dx*dx + dy*dy <= node.radius * node.radius * 2) {
                draggedNode = node;
                break;
            }
        }
    });

    window.addEventListener('mouseup', () => { draggedNode = null; });
    
    canvas.addEventListener('mousemove', (e) => {
        const rect = canvas.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;

        if (draggedNode) {
            draggedNode.x = mx;
            draggedNode.y = my;
            // Zero out velocity so it doesn't slingshot wildly
            draggedNode.vx = 0;
            draggedNode.vy = 0;
        }

        hoveredNode = null;
        for (let i = nodes.length - 1; i >= 0; i--) {
            const node = nodes[i];
            const dx = mx - node.x;
            const dy = my - node.y;
            if (dx*dx + dy*dy <= node.radius * node.radius * 2) {
                hoveredNode = node;
                canvas.style.cursor = 'pointer';
                break;
            }
        }
        if (!hoveredNode && !draggedNode) canvas.style.cursor = 'grab';
        if (draggedNode) canvas.style.cursor = 'grabbing';
    });

    // Physics Loop
    function update() {
        const k = 0.005; // Spring constant
        const damping = 0.85; // Friction
        const repulsion = 1500; // Node repulsion force

        // Apply forces
        for (let i = 0; i < nodes.length; i++) {
            let node = nodes[i];
            if (node === draggedNode) continue;

            // Repel from other nodes
            for (let j = 0; j < nodes.length; j++) {
                if (i === j) continue;
                let other = nodes[j];
                let dx = node.x - other.x;
                let dy = node.y - other.y;
                let distSq = dx*dx + dy*dy;
                if (distSq > 0 && distSq < 40000) {
                    let dist = Math.sqrt(distSq);
                    let force = repulsion / distSq;
                    node.vx += (dx/dist) * force;
                    node.vy += (dy/dist) * force;
                }
            }

            // Spring towards targets (for symptoms)
            if (node.type === 'symptom') {
                node.targets.forEach(targetId => {
                    let target = nodes.find(n => n.id === targetId);
                    if (target) {
                        let dx = target.x - node.x;
                        let dy = target.y - node.y;
                        let dist = Math.sqrt(dx*dx + dy*dy);
                        let targetDist = target.radius + node.radius + 60; // Ideal resting distance
                        
                        if (dist > 0) {
                            let force = (dist - targetDist) * k;
                            node.vx += (dx/dist) * force;
                            node.vy += (dy/dist) * force;
                        }
                    }
                });
            }

            // Keep inside bounds
            let margin = 50;
            if (node.x < margin) node.vx += 1;
            if (node.x > width - margin) node.vx -= 1;
            if (node.y < margin) node.vy += 1;
            if (node.y > height - margin) node.vy -= 1;

            // Apply velocity
            node.vx *= damping;
            node.vy *= damping;
            
            // Limit max speed
            let speed = Math.sqrt(node.vx*node.vx + node.vy*node.vy);
            if (speed > 5) {
                node.vx = (node.vx/speed) * 5;
                node.vy = (node.vy/speed) * 5;
            }

            node.x += node.vx;
            node.y += node.vy;
        }
    }

    // Render Loop
    function draw() {
        ctx.clearRect(0, 0, width, height);

        // Draw edges
        nodes.forEach(node => {
            if (node.type === 'symptom') {
                node.targets.forEach(targetId => {
                    let target = nodes.find(n => n.id === targetId);
                    if (target) {
                        let isHighlighted = (hoveredNode === node || hoveredNode === target || draggedNode === node || draggedNode === target);
                        
                        ctx.beginPath();
                        ctx.moveTo(node.x, node.y);
                        ctx.lineTo(target.x, target.y);
                        ctx.lineWidth = isHighlighted ? 3 : 1;
                        ctx.strokeStyle = isHighlighted ? colorLineHighlight : colorLine;
                        ctx.stroke();
                        
                        // Animated particles on highlighted lines
                        if (isHighlighted) {
                            let time = Date.now() / 1000;
                            let t = (time % 1); // 0 to 1
                            let px = node.x + (target.x - node.x) * t;
                            let py = node.y + (target.y - node.y) * t;
                            
                            ctx.beginPath();
                            ctx.arc(px, py, 4, 0, Math.PI*2);
                            ctx.fillStyle = colorGreen;
                            ctx.fill();
                        }
                    }
                });
            }
        });

        // Draw nodes
        nodes.forEach(node => {
            let isHovered = (hoveredNode === node || draggedNode === node);
            
            // Draw circle
            ctx.beginPath();
            ctx.arc(node.x, node.y, node.radius * (isHovered ? 1.05 : 1), 0, Math.PI*2);
            
            if (node.type === 'specialist') {
                ctx.fillStyle = node.color;
                ctx.fill();
                // Add soft glow
                ctx.shadowColor = node.color;
                ctx.shadowBlur = isHovered ? 20 : 10;
                ctx.fill();
                ctx.shadowBlur = 0;
            } else {
                ctx.fillStyle = '#fff';
                ctx.fill();
                ctx.lineWidth = 2;
                ctx.strokeStyle = isHovered ? colorGreen : colorTeal;
                ctx.stroke();
            }

            // Draw text
            ctx.font = node.type === 'specialist' ? 'bold 12px "Outfit", sans-serif' : '600 12px "Plus Jakarta Sans", sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            
            if (node.type === 'specialist') {
                ctx.fillStyle = '#fff';
                ctx.fillText(node.id.toUpperCase(), node.x, node.y);
            } else {
                ctx.fillStyle = isHovered ? colorGreen : colorTextMain;
                // Place text below node for symptoms
                ctx.fillText(node.id, node.x, node.y + node.radius + 14);
            }
        });
    }

    function animate() {
        update();
        draw();
        requestAnimationFrame(animate);
    }

    animate();
});
