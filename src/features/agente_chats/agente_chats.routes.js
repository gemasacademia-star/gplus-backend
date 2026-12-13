import { Router } from 'express';
import { agenteChatsController } from './agente_chats.controller.js';
import { authenticate } from '../../shared/middlewares/auth.middleware.js';
import { authorize } from '../../shared/middlewares/authorize.middleware.js';

const router = Router();

router.use(authenticate);
router.use(authorize('Administrador'));

router.get('/resumen', agenteChatsController.obtenerResumen);
router.get('/estabilidad', agenteChatsController.obtenerEstabilidad);
router.get('/dashboard', agenteChatsController.obtenerDashboard);
router.get('/conversaciones', agenteChatsController.listarConversaciones);
router.get('/conversaciones/:threadId/mensajes', agenteChatsController.obtenerMensajesPorThread);

export default router;
