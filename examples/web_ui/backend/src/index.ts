import express from 'express';
import cors from 'cors';

const app = express();
const HOST = process.env.HOST || '127.0.0.1';
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

app.get('/api/health', (_req, res) => {
	res.json({ status: 'ok' });
});

app.listen(Number(PORT), HOST, () => {
	console.log(`Server running on http://${HOST}:${PORT}`);
});
