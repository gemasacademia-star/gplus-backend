import { catchAsync } from '../../shared/utils/catchAsync.util.js';
import { apiResponse } from '../../shared/utils/response.util.js';
import { agenteChatsService } from './agente_chats.service.js';
import { obtenerDashboardRendimiento } from './agente_chats.dashboard.js';
import { obtenerEstabilidadAgente } from './agente_chats.estabilidad.js';

export const agenteChatsController = {
  obtenerResumen: catchAsync(async (_req, res) => {
    const data = await agenteChatsService.obtenerResumen();
    return apiResponse.success(res, {
      data,
      message: 'Resumen del agente obtenido correctamente',
    });
  }),

  obtenerEstabilidad: catchAsync(async (req, res) => {
    const { refresh } = req.query;
    const data = await obtenerEstabilidadAgente({
      forceRefresh: refresh === '1' || refresh === 'true',
    });
    res.set('Cache-Control', 'no-store');
    return apiResponse.success(res, {
      data,
      message: 'Estado de estabilidad del agente obtenido correctamente',
    });
  }),

  obtenerDashboard: catchAsync(async (req, res) => {
    const { fechaDesde, fechaHasta, refresh } = req.query;
    const data = await obtenerDashboardRendimiento({
      fechaDesde,
      fechaHasta,
      forceRefresh: refresh === '1' || refresh === 'true',
    });
    return apiResponse.success(res, {
      data,
      message: 'Dashboard del agente obtenido correctamente',
    });
  }),

  listarConversaciones: catchAsync(async (req, res) => {
    const { page, limit, search, fechaDesde, fechaHasta, tipo, enMensajes } = req.query;
    const data = await agenteChatsService.listarConversaciones({
      page,
      limit,
      search,
      fechaDesde,
      fechaHasta,
      tipo,
      enMensajes: enMensajes === '1' || enMensajes === 'true',
    });
    return apiResponse.success(res, {
      data,
      message: 'Conversaciones del agente obtenidas correctamente',
    });
  }),

  obtenerMensajesPorThread: catchAsync(async (req, res) => {
    const { threadId } = req.params;
    const { page, limit } = req.query;
    const data = await agenteChatsService.obtenerMensajesPorThread(
      decodeURIComponent(threadId),
      { page, limit }
    );
    return apiResponse.success(res, {
      data,
      message: 'Mensajes de la conversación obtenidos correctamente',
    });
  }),
};
