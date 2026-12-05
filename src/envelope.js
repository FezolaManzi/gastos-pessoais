// Conta do envelope e resumos mensais. Valores sempre em centavos.
import { normalizar } from './inter-ofx.js';
import { mesSeguinte } from './lancamento.js';
import {
  A_CLASSIFICAR, CARTAO_SEM_DETALHE, DESTINOS_EXTRA, EXTRA, FATURA, INVESTIMENTO, OUTRAS_ENTRADAS, PRESENTES, REPASSE, RESERVA, SALARIO, VIAGEM,
} from './categorias.js';

const TOLERANCIA_FIXO = 0.1;
const SEMPRE_FORA = [REPASSE, INVESTIMENTO, RESERVA, EXTRA];
const NAO_GASTO = [REPASSE, INVESTIMENTO, RESERVA, FATURA, SALARIO, OUTRAS_ENTRADAS, EXTRA];
export const DIA_LIMITE_INVESTIMENTO = 5;

export const CONFIG_PADRAO = {
  salario: 0,
  investimento: 0,
  fixos: [],
  foraDoEnvelope: [],
  fechamentos: {},
  inicioHistorico: null,
  reservaMeta: 1800000,
  reservaSaldo: 0,
  reservaSaldoEm: null,
  faturasAguardando: [],
};

export function diasNoMes(mes) {
  const [ano, m] = mes.split('-').map(Number);
  return new Date(Date.UTC(ano, m, 0)).getUTCDate();
}

export function totalFixos(config) {
  return config.fixos.reduce((t, f) => t + f.centavos, 0);
}

export function dinheiroLivre(config) {
  return config.salario - totalFixos(config) - config.investimento;
}

// Valor diferente do combinado não é o fixo: entra como gasto normal.
export function ehFixo(t, fixos) {
  if (t.centavos >= 0) return false;
  const nome = normalizar(t.contraparte);
  return fixos.some((f) => new RegExp(f.padrao, 'i').test(nome)
    && Math.abs(-t.centavos - f.centavos) <= f.centavos * TOLERANCIA_FIXO);
}

export function contaNoEnvelope(t, config) {
  if (t.tipo === 'pagamento_fatura') return t.categoria === CARTAO_SEM_DETALHE;
  if (t.tipo === 'pix_recebido') return false;
  if (t.centavos > 0 && !['pix_devolvido', 'cartao'].includes(t.tipo)) return false;
  if (SEMPRE_FORA.includes(t.categoria) || config.foraDoEnvelope.includes(t.categoria)) return false;
  return !ehFixo(t, config.fixos);
}

// A sobra ou falta passa de um dia para o outro porque a conta é acumulada no mês.
export function calcularEnvelope(config, transacoes, hoje) {
  const mes = hoje.slice(0, 7);
  const dia = Number(hoje.slice(8, 10));
  const dias = diasNoMes(mes);
  const livre = dinheiroLivre(config);
  const doMes = transacoes.filter((t) => t.data.slice(0, 7) === mes && t.data <= hoje && contaNoEnvelope(t, config));
  const gastoHoje = doMes.filter((t) => t.data === hoje).reduce((s, t) => s - t.centavos, 0);
  const gastoMes = doMes.reduce((s, t) => s - t.centavos, 0);
  const acumulado = (d) => Math.round((livre * d) / dias);
  const saldoAnterior = acumulado(dia - 1) - (gastoMes - gastoHoje);
  return {
    livre,
    dias,
    dia,
    porDia: Math.round(livre / dias),
    gastoHoje,
    gastoMes,
    saldoAnterior,
    podeHoje: acumulado(dia) - gastoMes,
    restaMes: livre - gastoMes,
  };
}

const somaSaidas = (lista) => lista.reduce((s, t) => s - t.centavos, 0);

export function investidoNoMes(transacoes, mes) {
  const doMes = transacoes.filter((t) => t.data.slice(0, 7) === mes);
  const investimento = somaSaidas(doMes.filter((t) => t.categoria === INVESTIMENTO));
  const reserva = somaSaidas(doMes.filter((t) => t.categoria === RESERVA));
  return { investimento, reserva, total: investimento + reserva };
}

// O investimento do mês (Investimento + Reserva) deve estar completo até o dia 5.
// Se o extrato importado não chega ao dia 5, a transferência pode já ter sido feita.
export function statusInvestimento(config, transacoes, hoje, ultimoExtrato) {
  const mes = hoje.slice(0, 7);
  const prazo = `${mes}-${String(DIA_LIMITE_INVESTIMENTO).padStart(2, '0')}`;
  const { investimento, reserva, total } = investidoNoMes(transacoes, mes);
  const falta = Math.max(0, config.investimento - total);
  return {
    meta: config.investimento,
    investimento,
    reserva,
    investido: total,
    falta,
    atrasado: falta > 0 && hoje > prazo,
    extratoAntesDoPrazo: !ultimoExtrato || ultimoExtrato < prazo,
  };
}

// O saldo informado vale até a data em que foi informado; transferências para a Reserva depois disso somam.
export function saldoReserva(config, transacoes) {
  const desde = config.reservaSaldoEm;
  return config.reservaSaldo + somaSaidas(transacoes.filter((t) => t.categoria === RESERVA && (!desde || t.data > desde)));
}

function gastoNoEnvelope(config, transacoes, mes) {
  return transacoes
    .filter((t) => t.data.slice(0, 7) === mes && contaNoEnvelope(t, config))
    .reduce((s, t) => s - t.centavos, 0);
}

// O livre de cada mês fica guardado ao fechar, para um aumento futuro não reescrever o passado.
// O gasto continua calculado na hora: um extrato importado depois ainda corrige o histórico.
export function registrarFechamentos(config, transacoes, hoje) {
  const atual = hoje.slice(0, 7);
  const meses = transacoes
    .map((t) => t.data.slice(0, 7))
    .filter((m) => m < atual && (!config.inicioHistorico || m >= config.inicioHistorico))
    .sort();
  if (!config.salario || !meses.length) return null;
  const fechamentos = { ...config.fechamentos };
  let mudou = false;
  for (let m = meses[0]; m < atual; m = mesSeguinte(m)) {
    if (!fechamentos[m]) {
      fechamentos[m] = { livre: dinheiroLivre(config), reserva: false };
      mudou = true;
    }
  }
  return mudou ? fechamentos : null;
}

export function historicoFechamentos(config, transacoes) {
  return Object.entries(config.fechamentos)
    .map(([mes, f]) => {
      const gasto = gastoNoEnvelope(config, transacoes, mes);
      return { mes, livre: f.livre, gasto, resultado: f.livre - gasto, reserva: f.reserva };
    })
    .sort((a, b) => b.mes.localeCompare(a.mes));
}

function somarPorCategoria(lista) {
  const mapa = new Map();
  for (const t of lista) mapa.set(t.categoria, (mapa.get(t.categoria) || 0) - t.centavos);
  return mapa;
}

export function resumoMes(transacoes, mes, config) {
  const doMes = transacoes.filter((t) => t.data.slice(0, 7) === mes);
  const gastos = doMes.filter((t) => !NAO_GASTO.includes(t.categoria));
  const porCategoria = somarPorCategoria(gastos);
  const total = [...porCategoria.values()].reduce((a, b) => a + b, 0);
  const diaADia = gastos
    .filter((t) => ![VIAGEM, PRESENTES].includes(t.categoria) && !ehFixo(t, config.fixos))
    .reduce((s, t) => s - t.centavos, 0);
  const aportes = investidoNoMes(doMes, mes);
  const extras = doMes.filter((t) => t.categoria === EXTRA);
  const porDestino = new Map(DESTINOS_EXTRA.map((d) => [d, 0]));
  for (const t of extras) {
    const destino = DESTINOS_EXTRA.includes(t.destino) ? t.destino : DESTINOS_EXTRA.at(-1);
    porDestino.set(destino, porDestino.get(destino) + t.centavos);
  }
  return {
    mes,
    total,
    diaADia,
    aporte: aportes.total,
    investimento: aportes.investimento,
    reserva: aportes.reserva,
    extras: { total: extras.reduce((s, t) => s + t.centavos, 0), porDestino },
    viagem: porCategoria.get(VIAGEM) || 0,
    porCategoria,
    aClassificar: porCategoria.get(A_CLASSIFICAR) || 0,
  };
}

export function compararMeses(atual, anterior) {
  const nomes = new Set([...atual.porCategoria.keys(), ...anterior.porCategoria.keys()]);
  return [...nomes]
    .map((categoria) => ({
      categoria,
      atual: atual.porCategoria.get(categoria) || 0,
      anterior: anterior.porCategoria.get(categoria) || 0,
    }))
    .sort((a, b) => b.atual - a.atual);
}

export function relatorioItens(transacoes, mes) {
  const mapa = new Map();
  for (const t of transacoes) {
    if (t.data.slice(0, 7) !== mes) continue;
    const lancados = t.detalhe?.itens || [{ item: t.item || t.detalhe?.item, centavos: t.centavos }];
    for (const { item, centavos } of lancados) {
      if (!item) continue;
      const r = mapa.get(item) || { item, quantidade: 0, total: 0 };
      r.quantidade += 1;
      r.total -= centavos;
      mapa.set(item, r);
    }
  }
  return [...mapa.values()].sort((a, b) => b.total - a.total);
}
