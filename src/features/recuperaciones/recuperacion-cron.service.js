import { prisma } from '../../config/database.config.js';
import { logger } from '../../shared/utils/logger.util.js';
import { cargarFeriadosActivos, sumarDiasSinFeriados } from '../../shared/utils/feriado.util.js';
import { DIAS_VIGENCIA_TICKET } from './recuperacion.service.js';

class RecuperacionCronService {
  async ejecutarLimpiezaTickets() {
    const hoy = new Date();
    const corte = new Date();
    corte.setUTCDate(corte.getUTCDate() - DIAS_VIGENCIA_TICKET);

    // 🎉 G-27: la vigencia (falta + 60) no cuenta los feriados, así que los candidatos
    // por fecha se filtran con la misma cuenta que ve el alumno (obtenerPendientes).
    const candidatos = await prisma.recuperaciones.findMany({
      where: {
        estado: 'PENDIENTE',
        es_por_lesion: false,
        fecha_falta: { lt: corte },
      },
      select: { id: true, fecha_falta: true },
    });
    const indiceFeriados = await cargarFeriadosActivos(prisma);
    const vencidos = candidatos
      .filter((t) => sumarDiasSinFeriados(t.fecha_falta, DIAS_VIGENCIA_TICKET, indiceFeriados) < hoy)
      .map((t) => t.id);

    const ticketsActualizados = await prisma.recuperaciones.updateMany({
      where: { id: { in: vencidos } },
      data: { estado: 'VENCIDA' },
    })
    logger.info(`Se marcaron ${ticketsActualizados.count} tickets como vencidos.`);
  }

  // Deshabilitado para que el coordinador pueda marcar al recuperante, incluso días después
  // async ejecutarLimpiezaTicketsProgramados() {
  //   const hoy = new Date();
  //   hoy.setUTCHours(0, 0, 0, 0)
  //   const ticketsActualizados = await prisma.recuperaciones.updateMany({
  //     where: {
  //       estado: 'PROGRAMADA',
  //       fecha_programada: {
  //         lt: hoy,
  //       }
  //     },
  //     data: {
  //       estado: 'COMPLETADA_FALTA',
  //     }
  //   })
  //   logger.info(`Se actualizaron ${ticketsActualizados.count} recuperaciones como COMPLETADA_FALTA.`);
  // }
}

export const recuperacionCronService = new RecuperacionCronService();
