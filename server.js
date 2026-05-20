const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const cors = require('cors');
const multer = require('multer');
const csv = require('csv-parser');
const fs = require('fs');
const path = require('path');

const app = express();
// Deployment ke liye port dynamic kar diya hai
const PORT = process.env.PORT || 3000;

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// Database setup
const db = new sqlite3.Database('./laptop_management.db', (err) => {
    if (err) {
        console.error('Error opening database:', err);
    } else {
        console.log('Database connected successfully');
        initDatabase();
    }
});

// Initialize database tables
function initDatabase() {
    db.serialize(() => {
        // Stock table
        db.run(`
            CREATE TABLE IF NOT EXISTS stock (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                model TEXT NOT NULL,
                serial_number TEXT UNIQUE NOT NULL,
                status TEXT DEFAULT 'available',
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);

        // Sales table
        db.run(`
            CREATE TABLE IF NOT EXISTS sales (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                stock_id INTEGER,
                model TEXT NOT NULL,
                serial_number TEXT,
                customer_name TEXT NOT NULL,
                price REAL NOT NULL,
                sale_date DATETIME DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (stock_id) REFERENCES stock(id)
            )
        `);

        // Repairs table
        db.run(`
            CREATE TABLE IF NOT EXISTS repairs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                stock_id INTEGER,
                model TEXT NOT NULL,
                serial_number TEXT,
                issue TEXT NOT NULL,
                technician TEXT,
                status TEXT DEFAULT 'pending',
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                fixed_at DATETIME,
                FOREIGN KEY (stock_id) REFERENCES stock(id)
            )
        `);

        // Activity log table
        db.run(`
            CREATE TABLE IF NOT EXISTS activity_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                action TEXT NOT NULL,
                details TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            )
        `);

        console.log('Database tables initialized');
    });
}

// Helper function to log activity
function logActivity(action, details) {
    return new Promise((resolve, reject) => {
        db.run(
            'INSERT INTO activity_log (action, details) VALUES (?, ?)',
            [action, details],
            (err) => {
                if (err) reject(err);
                else resolve();
            }
        );
    });
}

// Generate serial number
function generateSerial(prefix) {
    const randomStr = Math.random().toString(36).substring(2, 8).toUpperCase();
    return `${prefix}-${randomStr}`;
}

// API Routes

// Dashboard data
app.get('/api/dashboard', (req, res) => {
    const dashboard = {
        stock: [],
        sales: [],
        repairs: [],
        logs: []
    };

    db.all('SELECT * FROM stock WHERE status = "available" ORDER BY created_at DESC', [], (err, stock) => {
        if (err) {
            return res.status(500).json({ error: err.message });
        }
        dashboard.stock = stock;

        db.all('SELECT * FROM sales ORDER BY sale_date DESC LIMIT 50', [], (err, sales) => {
            if (err) {
                return res.status(500).json({ error: err.message });
            }
            dashboard.sales = sales;

            db.all('SELECT * FROM repairs ORDER BY created_at DESC', [], (err, repairs) => {
                if (err) {
                    return res.status(500).json({ error: err.message });
                }
                dashboard.repairs = repairs;

                db.all('SELECT * FROM activity_log ORDER BY created_at DESC LIMIT 20', [], (err, logs) => {
                    if (err) {
                        return res.status(500).json({ error: err.message });
                    }
                    dashboard.logs = logs;
                    res.json(dashboard);
                });
            });
        });
    });
});

// Add stock
app.post('/api/stock', async (req, res) => {
    const { model, serial_prefix = 'SN', quantity = 1 } = req.body;

    if (!model) {
        return res.status(400).json({ error: 'Model is required' });
    }

    const items = [];
    const stmt = db.prepare('INSERT INTO stock (model, serial_number) VALUES (?, ?)');

    for (let i = 0; i < quantity; i++) {
        const serial = generateSerial(serial_prefix);
        stmt.run(model, serial);
        items.push({ model, serial });
    }

    stmt.finalize(async (err) => {
        if (err) {
            return res.status(500).json({ error: err.message });
        }

        await logActivity('STOCK_ADDED', `Added ${quantity}x ${model}`);
        res.json({ message: 'Stock added successfully', items });
    });
});

// Add repair (moves from stock to repair)
app.post('/api/repairs', async (req, res) => {
    const { model, issue, technician } = req.body;

    if (!model || !issue) {
        return res.status(400).json({ error: 'Model and issue are required' });
    }

    // Find first available item of this model
    db.get(
        'SELECT * FROM stock WHERE model = ? AND status = "available" LIMIT 1',
        [model],
        async (err, item) => {
            if (err) {
                return res.status(500).json({ error: err.message });
            }

            if (!item) {
                return res.status(404).json({ error: 'No stock available for this model' });
            }

            // Update stock status
            db.run(
                'UPDATE stock SET status = "in_repair" WHERE id = ?',
                [item.id],
                async (err) => {
                    if (err) {
                        return res.status(500).json({ error: err.message });
                    }

                    // Add to repairs
                    db.run(
                        'INSERT INTO repairs (stock_id, model, serial_number, issue, technician) VALUES (?, ?, ?, ?, ?)',
                        [item.id, model, item.serial_number, issue, technician],
                        async (err) => {
                            if (err) {
                                return res.status(500).json({ error: err.message });
                            }

                            await logActivity('REPAIR_INTAKE', `${model} (SN: ${item.serial_number}) moved to repair`);
                            res.json({ message: 'Item moved to repair', item });
                        }
                    );
                }
            );
        }
    );
});

// Mark repair as fixed — aur stock mein wapas add karo
app.put('/api/repairs/:id/fix', async (req, res) => {
    const { id } = req.params;

    db.get('SELECT * FROM repairs WHERE id = ?', [id], async (err, repair) => {
        if (err) return res.status(500).json({ error: err.message });
        if (!repair) return res.status(404).json({ error: 'Repair nahi mili' });

        db.run(
            'UPDATE repairs SET status = "fixed", fixed_at = CURRENT_TIMESTAMP WHERE id = ?',
            [id],
            async (err) => {
                if (err) return res.status(500).json({ error: err.message });

                db.run(
                    'UPDATE stock SET status = "available" WHERE id = ?',
                    [repair.stock_id],
                    async (err) => {
                        if (err) return res.status(500).json({ error: err.message });

                        await logActivity(
                            'REPAIR_RETURNED',
                            `${repair.model} (SN: ${repair.serial_number}) repair complete — stock mein wapas aaya`
                        );
                        res.json({ message: 'Repair fixed, stock mein wapas aa gaya' });
                    }
                );
            }
        );
    });
});

// Make sale
app.post('/api/sales', async (req, res) => {
    const { model, customer_name, quantity = 1, price = 0 } = req.body;

    if (!model) {
        return res.status(400).json({ error: 'Model is required' });
    }

    // Get available items
    db.all(
        'SELECT * FROM stock WHERE model = ? AND status = "available" LIMIT ?',
        [model, quantity],
        async (err, items) => {
            if (err) {
                return res.status(500).json({ error: err.message });
            }

            if (items.length < quantity) {
                return res.status(400).json({ 
                    error: `Only ${items.length} units available`
                });
            }

            const saleStmt = db.prepare(
                'INSERT INTO sales (stock_id, model, serial_number, customer_name, price) VALUES (?, ?, ?, ?, ?)'
            );

            const updateStmt = db.prepare(
                'UPDATE stock SET status = "sold" WHERE id = ?'
            );

            items.forEach(item => {
                saleStmt.run(item.id, model, item.serial_number, customer_name, price);
                updateStmt.run(item.id);
            });

            saleStmt.finalize();
            updateStmt.finalize(async (err) => {
                if (err) {
                    return res.status(500).json({ error: err.message });
                }

                await logActivity('SALE', `Sold ${quantity}x ${model} to ${customer_name}`);
                res.json({ 
                    message: 'Sale completed successfully',
                    items: items
                });
            });
        }
    );
});

// Import CSV
const upload = multer({ dest: 'uploads/' });

app.post('/api/import-csv', upload.single('file'), (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded' });
    }

    const results = [];
    const filePath = req.file.path;

    fs.createReadStream(filePath)
        .pipe(csv())
        .on('data', (data) => results.push(data))
        .on('end', async () => {
            let count = 0;
            const stmt = db.prepare('INSERT INTO stock (model, serial_number) VALUES (?, ?)');

            for (const row of results) {
                const model = row.model || row.Model || row.MODEL;
                const serial = row.serial || row.Serial || row.SERIAL || generateSerial('CSV');

                if (model) {
                    stmt.run(model, serial);
                    count++;
                }
            }

            stmt.finalize(async (err) => {
                // Delete uploaded file
                fs.unlinkSync(filePath);

                if (err) {
                    return res.status(500).json({ error: err.message });
                }

                await logActivity('CSV_IMPORT', `Imported ${count} items from CSV`);
                res.json({ message: 'CSV imported successfully', count });
            });
        })
        .on('error', (error) => {
            fs.unlinkSync(filePath);
            res.status(500).json({ error: 'Error parsing CSV file' });
        });
});

// Get stats
app.get('/api/stats', (req, res) => {
    const stats = {};

    db.get('SELECT COUNT(*) as count FROM stock WHERE status = "available"', [], (err, result) => {
        stats.available = result ? result.count : 0;

        db.get('SELECT COUNT(*) as count FROM stock WHERE status = "in_repair"', [], (err, result) => {
            stats.in_repair = result ? result.count : 0;

            db.get('SELECT COUNT(*) as count FROM sales', [], (err, result) => {
                stats.sold = result ? result.count : 0;

                db.get('SELECT SUM(price) as total FROM sales', [], (err, result) => {
                    stats.revenue = result && result.total ? result.total : 0;
                    res.json(stats);
                });
            });
        });
    });
});

// Start server (Console log fix backticks ke sath)
app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
    console.log(`API endpoint: http://localhost:${PORT}/api`);
});

// Graceful shutdown
process.on('SIGINT', () => {
    db.close((err) => {
        if (err) {
            console.error('Error closing database:', err);
        } else {
            console.log('Database connection closed');
        }
        process.exit(0);
    });
});