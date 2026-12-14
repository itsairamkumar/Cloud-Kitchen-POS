# Cloud Kitchen & Retail POS — Google Sheets + Apps Script

A fast, decoupled, production-ready **Cloud Kitchen & Retail Point of Sale (POS)** web application powered by **Vanilla JavaScript** on the frontend and **Google Sheets + Google Apps Script** as a real-time REST API backend.

**Live Demo:** https://itsairamkumar.github.io/Cloud-Kitchen-POS/

![Cloud Kitchen POS Hero](hero-kitchen.jpg)

---

## Demo Credentials (Role-Based Access Control)

| Role | Username | PIN | Max Discount | Permissions |
| :--- | :--- | :--- | :--- | :--- |
| **ADMIN** | `admin` | `1234` | `100%` | Full access: Terminal, Dashboard, Products CRUD (Add/Edit/Delete), All Sales + Void, Users & RBAC, Settings, Z-Report |
| **MANAGER** | `manager` | `2222` | `25%` | Terminal, Dashboard, Products (Add/Edit only, no delete), All Sales + Reprint, Z-Report |
| **CASHIER** | `cashier` | `0000` | `5%` | Sale Terminal & Own Sales History / Reprint only |

---

## Key Features

- **Server-Side & Client-Side RBAC**: PIN login with interactive keypad, role-scoped navigation (`ADMIN`, `MANAGER`, `CASHIER`), and backend HMAC token verification.
- **Fast Sale Terminal & Barcode Engine**: Instant product search, category quick-filter pills, rapid barcode scanner detection, stock-capped cart controls, and Hold / Recall orders.
- **Split Cash + UPI Checkout & Dynamic UPI QR**: Accepts Cash, Card, UPI, or **Cash + UPI split payments** with an interactive payment QR modal built with a zero-dependency client-side QR encoder.
- **80mm Thermal Receipt Printing**: Dedicated `@media print` 80mm receipt layout with custom shop header (address, phone, GSTIN), itemized bill, UPI QR, Code-128 style Sale ID barcode, and custom footer.
- **Day-End Closing Z-Report**: Full cash drawer reconciliation (opening float, cash/UPI/card totals, discounts, voided bills, variance, and staff breakdown) printable on 80mm rolls.
- **Customer-Facing 2nd Screen Display**: Open `?display=customer` on any spare tablet or phone to show customers their live itemized bill, discount, and scannable UPI QR in real time.
- **Smart Combo Upsell Predictor**: Analyzes historical `Sales` co-purchases to surface 1-tap combo suggestions directly inside the cart.
- **Live Analytics & Auto-Sync**: Hourly SVG revenue chart, low-stock (`< 5`) watchlist with quick restock, and automatic background sync with `localStorage` offline queueing (`Pending Sync`).

---

## Author & License

Created and maintained by **A Sairam Kumar Patro** ([itsairamkumar@gmail.com](mailto:itsairamkumar@gmail.com)).

Copyright &copy; 2026 **A Sairam Kumar Patro**. Released under the [MIT License](LICENSE).
