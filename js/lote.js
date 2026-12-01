/*
 * Colar pedidos em lote.
 * Recebe uma tabela de texto (de preferência organizada pelo Claude), confere cada
 * linha, completa preço, prazo e vendedor pelo histórico do cliente, mostra uma tela
 * de conferência e grava os pedidos como se tivessem sido digitados à mão.
 *
 * Formato: uma linha de cabeçalho e uma linha por pedido, separadas por ";" (ou TAB).
 *   CNPJ;CLIENTE;PEDIDO_CLIENTE;DATA;PUDIM_CX;PUDIM_VALOR_UN;BRIGADEIRAO_CX;BRIGADEIRAO_VALOR_UN;PRAZO;VENDEDOR;TIPO;OBS
 * Também aceita uma lista JSON com as mesmas chaves.
 */
(function () {
  'use strict';

  const Lote = {};
  const chave = (s) => U.norm(s).replace(/[^a-z0-9]/g, '');

  /** Cabeçalho esperado para os produtos da empresa atual. */
  Lote.cabecalho = () => {
    const prods = D.produtos().map((p) => chave(p.nome).toUpperCase());
    return ['CNPJ', 'CLIENTE', 'PEDIDO_CLIENTE', 'DATA', ...prods.flatMap((n) => [`${n}_CX`, `${n}_VALOR_UN`]), 'PRAZO', 'VENDEDOR', 'TIPO', 'OBS'].join(';');
  };

  /** Instruções prontas para colar no Claude junto com os pedidos bagunçados. */
  Lote.instrucoes = () => {
    const prods = D.produtos();
    return `Organize os pedidos abaixo em uma tabela de texto, uma linha por pedido (um pedido = uma loja/CNPJ), separando as colunas com ponto e vírgula, exatamente com este cabeçalho:

${Lote.cabecalho()}

Regras:
- CNPJ: o CNPJ da loja que vai receber (com ou sem pontuação). Cada filial é um pedido separado.
- CLIENTE: razão social ou nome da loja como aparece no pedido.
- PEDIDO_CLIENTE: o número do pedido de compra do cliente, se houver.
- DATA: data do pedido no formato dd/mm/aaaa (deixe vazio se não houver).
${prods.map((p) => `- ${chave(p.nome).toUpperCase()}_CX: quantidade de CAIXAS de ${p.nome} (caixa com ${p.unidades_caixa} unidades). Se o pedido vier em unidades, divida por ${p.unidades_caixa}. Use 0 se não tiver.\n- ${chave(p.nome).toUpperCase()}_VALOR_UN: preço por UNIDADE de ${p.nome}, só se estiver escrito no pedido; senão deixe vazio.`).join('\n')}
- PRAZO: prazo de pagamento (ex.: 28 dias), só se estiver escrito; senão deixe vazio.
- VENDEDOR: só se estiver escrito; senão deixe vazio.
- TIPO: VENDA, BONIFICACAO ou TROCA (padrão VENDA).
- OBS: observações relevantes (horário de entrega etc.); não use ponto e vírgula dentro dos campos.
- Não invente dados. Se algo estiver ilegível ou ambíguo, deixe vazio e me avise depois da tabela.
- Responda com a tabela dentro de um bloco de código e, depois dele, uma lista do que ficou duvidoso.

PEDIDOS:
`;
  };

  function dataIso(s) {
    s = String(s || '').trim();
    let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return `${m[1]}-${m[2]}-${m[3]}`;
    m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/);
    if (m) {
      const y = m[3].length === 2 ? '20' + m[3] : m[3];
      return `${y}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
    }
    return '';
  }

  /** Lê o texto colado e devolve uma lista de objetos {campo: valor} com chaves normalizadas. */
  Lote.ler = (texto) => {
    let t = String(texto || '').replace(/```[a-z]*\n?/gi, '').replace(/\r/g, '').trim();
    if (!t) return [];
    if (/^[[{]/.test(t)) {
      let j = JSON.parse(t);
      if (!Array.isArray(j)) j = j.pedidos || [j];
      return j.map((o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [chave(k), v == null ? '' : String(v)])));
    }
    const linhas = t.split('\n').map((l) => l.trim()).filter((l) => l && !/^[-|:\s]+$/.test(l));
    const cab = linhas.shift();
    const sep = cab.includes('\t') ? '\t' : cab.includes(';') ? ';' : cab.includes('|') ? '|' : ',';
    const limpa = (l) => l.replace(/^\|/, '').replace(/\|$/, '');
    const keys = limpa(cab).split(sep).map(chave);
    return linhas.map((l) => {
      const cols = limpa(l).split(sep);
      const o = {};
      keys.forEach((k, i) => { o[k] = (cols[i] || '').trim(); });
      return o;
    });
  };

  /** Converte as linhas lidas em pedidos prontos, com avisos e erros por linha. */
  Lote.montar = (linhas) => {
    const prods = D.produtos();
    const existentes = D.pedidos();
    return linhas.map((o) => {
      const avisos = [], erros = [];
      const get = (re) => { const k = Object.keys(o).find((x) => re.test(x)); return k ? o[k] : ''; };
      const cnpj = U.digits(get(/^(cnpj|cpf)/));
      const nome = get(/^(cliente|razao|nome|loja)/);
      let cli = null;
      if (cnpj) {
        const achados = D.clientesPorCnpj(cnpj);
        cli = achados[0] || null;
        if (!cli && !U.validCnpj(cnpj) && cnpj.length !== 11) erros.push('CNPJ inválido');
        else if (!cli) avisos.push('cliente novo: será cadastrado com CNPJ e nome');
      } else if (nome) {
        const n = U.norm(nome);
        const hits = Store.list('clientes').filter((c) => U.norm(c.razao_social).includes(n) || U.norm(c.nome_fantasia).includes(n));
        if (hits.length === 1) { cli = hits[0]; avisos.push('cliente achado pelo nome (sem CNPJ)'); }
        else erros.push(hits.length ? `sem CNPJ e ${hits.length} clientes com esse nome` : 'sem CNPJ e cliente não encontrado');
      } else erros.push('sem CNPJ e sem nome');
      const cnpjFinal = cli ? cli.cnpj : cnpj;

      const tipoTxt = U.norm(get(/^tipo/));
      const tipo = /bonif/.test(tipoTxt) ? 'bonificacao' : /troca/.test(tipoTxt) ? 'troca' : 'venda';

      const itens = [];
      for (const p of prods) {
        const base = chave(p.nome);
        const ks = Object.keys(o).filter((k) => k.startsWith(base));
        const kVal = ks.find((k) => /(valor|preco|vlr|un$|unit)/.test(k.slice(base.length)));
        const kCx = ks.find((k) => k !== kVal);
        const cx = U.parseNum(kCx ? o[kCx] : 0);
        if (!(cx > 0)) continue;
        if (cx % 1) avisos.push(`${p.nome}: ${U.num(cx)} caixas (fração)`);
        let vu = U.parseNum(kVal ? o[kVal] : 0);
        let origem = 'pedido';
        const upc = +p.unidades_caixa || 1;
        const ult = cnpjFinal ? D.ultimoPreco(cnpjFinal, p.id) : null;
        // Valor que parece ser da caixa (muito acima do unitário) é convertido
        if (vu > 0 && upc > 1 && (ult ? vu > ult * upc * 0.6 : vu > 15)) {
          vu = U.round2(vu / upc);
          avisos.push(`${p.nome}: valor parecia ser da caixa, convertido para ${U.money(vu)}/un`);
        }
        if (!(vu > 0)) {
          if (ult != null) { vu = ult; origem = 'último preço'; }
          else if (tipo !== 'troca') { erros.push(`${p.nome}: sem preço no pedido e sem preço anterior do cliente`); origem = '—'; }
        } else if (ult != null && Math.abs(vu - ult) > 0.009) avisos.push(`${p.nome}: preço ${U.money(vu)} diferente do último (${U.money(ult)})`);
        itens.push({ produto_id: p.id, caixas: cx, valor_unitario: vu, origem });
      }
      if (!itens.length) erros.push('nenhuma quantidade informada');

      let prazo = get(/^prazo/), prazoOrigem = 'pedido';
      if (!prazo && tipo === 'venda' && cnpjFinal) {
        const u = D.ultimoPedido(cnpjFinal, (x) => x.tipo === 'venda' && !!(x.prazo || '').trim() && !/BONIFICA/i.test(x.prazo));
        prazo = u ? u.prazo : ''; prazoOrigem = u ? 'último' : '';
      }
      if (tipo !== 'venda') prazo = '';
      let vendedor = get(/^(vendedor|representante)/), vendOrigem = 'pedido';
      if (!vendedor && cnpjFinal) {
        const u = D.ultimoPedido(cnpjFinal, (x) => !!(x.vendedor || '').trim());
        vendedor = u ? u.vendedor : (cli && cli.vendedor) || ''; vendOrigem = vendedor ? 'último' : '';
      }
      const pedidoCliente = get(/^(pedidocliente|pedido|numpedido|nped|ordem)/).replace(/^n[ºo°.]*\s*/i, '');
      if (pedidoCliente) {
        const dup = existentes.find((x) => x.status !== 'cancelado' && U.digits(x.pedido_cliente) && U.digits(x.pedido_cliente) === U.digits(pedidoCliente) && U.digits(x.cnpj) === U.digits(cnpjFinal));
        if (dup) erros.push(`já existe: pedido ${dup.numero} com o mesmo nº de pedido do cliente`);
      }
      const data = dataIso(get(/^data/)) || U.today();
      return {
        incluir: !erros.length, erros, avisos, cli, cnpj: cnpjFinal, nome: cli ? cli.razao_social : nome, tipo, itens, prazo, prazoOrigem,
        vendedor, vendOrigem, pedido_cliente: pedidoCliente, data, observacao: get(/^(obs|observ)/), total: D.pedidoTotal(itens),
      };
    });
  };

  /** Grava os pedidos marcados. Retorna a quantidade gravada. */
  Lote.gravar = (rows) => {
    let numero = D.proximoNumero('pedidos');
    const peds = [];
    for (const r of rows) {
      if (!r.incluir || r.erros.length) continue;
      let c = r.cli;
      if (!c) {
        c = Store.save('clientes', { cnpj: U.fmtDoc(r.cnpj), razao_social: (r.nome || '').toUpperCase() || U.fmtDoc(r.cnpj), vendedor: r.vendedor });
        r.cli = c;
      }
      const itens = r.itens.map(({ produto_id, caixas, valor_unitario }) => ({ produto_id, caixas, valor_unitario }));
      peds.push({
        numero: numero++, empresa_id: D.empresaId(), cliente_id: c.id, cnpj: U.fmtDoc(c.cnpj), cliente_nome: c.razao_social,
        cliente_email: c.email || '', cidade: c.cidade || '', bairro: c.bairro || '', uf: c.uf || '', vendedor: r.vendedor,
        data_pedido: r.data, prazo: r.prazo, tipo: r.tipo, pedido_cliente: r.pedido_cliente, observacao: r.observacao,
        itens, total: D.pedidoTotal(itens), status: 'ativo', nota: '', canhoto: false,
      });
    }
    if (peds.length) Store.saveMany('pedidos', peds);
    return peds.length;
  };

  // ---------------------------------------------------------------
  // Telas
  // ---------------------------------------------------------------
  Lote.abrir = async (textoInicial) => {
    let texto = textoInicial || '';
    const v = await U.modal({
      title: 'Colar pedidos em lote', wide: true,
      body: `
        <p class="muted">1. Clique em <b>Copiar instruções para o Claude</b>, cole no Claude e, logo abaixo, cole os pedidos bagunçados (texto, PDF ou print).<br>
        2. Copie a tabela que o Claude devolver e cole aqui. Também dá para colar direto de uma planilha.</p>
        <div class="actions" style="justify-content:flex-start;margin-bottom:10px">
          <button type="button" class="btn btn-soft" id="lote-copiar">${U.icon('copy', 16)} Copiar instruções para o Claude</button>
          <span class="muted small">Cabeçalho esperado: <code style="font-size:11.5px">${U.esc(Lote.cabecalho())}</code></span>
        </div>
        <textarea id="lote-texto" rows="14" style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12.5px" placeholder="${U.esc(Lote.cabecalho())}&#10;76.189.406/0023-31;CONDOR SUPER CENTER LTDA;9939395;20/11/2026;10;;0;;;;VENDA;">${U.esc(texto)}</textarea>`,
      buttons: [{ label: 'Cancelar', value: null }, {
        label: 'Conferir pedidos', cls: 'btn-primary', value: 'ok',
        validate: (w) => { texto = w.querySelector('#lote-texto').value; if (!texto.trim()) { U.toast('Cole a tabela de pedidos', 'warn'); return false; } return true; },
      }],
      onOpen: (w) => {
        w.querySelector('#lote-copiar').onclick = async () => {
          const ins = Lote.instrucoes();
          try { await navigator.clipboard.writeText(ins); U.toast('Instruções copiadas. Cole no Claude e, abaixo, os pedidos.'); }
          catch (e) { w.querySelector('#lote-texto').value = ins; U.toast('Não consegui copiar automaticamente: as instruções foram colocadas na caixa de texto.', 'warn', 6000); }
        };
      },
    });
    if (v !== 'ok') return;
    let linhas;
    try { linhas = Lote.ler(texto); } catch (e) { U.toast('Não consegui ler o texto: ' + e.message, 'error', 6000); return Lote.abrir(texto); }
    if (!linhas.length) { U.toast('Nenhuma linha de pedido encontrada abaixo do cabeçalho', 'warn'); return Lote.abrir(texto); }
    if (!linhas.some((o) => Object.keys(o).some((k) => /^(cnpj|cliente|razao|nome|loja)/.test(k)))) {
      U.toast('Cabeçalho não reconhecido. A primeira linha precisa ter as colunas (CNPJ;CLIENTE;...).', 'error', 7000);
      return Lote.abrir(texto);
    }
    Lote.conferir(Lote.montar(linhas), texto);
  };

  Lote.conferir = async (rows, texto) => {
    const prods = D.produtos();
    const nomeP = (id) => (prods.find((p) => p.id === id) || {}).nome || '?';
    const linha = (r, i) => {
      const st = r.erros.length ? `<span class="badge b-danger">Erro</span>` : r.avisos.length ? `<span class="badge b-warn">Conferir</span>` : `<span class="badge b-ok">OK</span>`;
      const msgs = [...r.erros.map((e) => `<span class="negv">${U.esc(e)}</span>`), ...r.avisos.map((a) => U.esc(a))].join('<br>');
      return `<tr>
        <td><input type="checkbox" data-i="${i}" ${r.incluir ? 'checked' : ''} ${r.erros.length ? 'disabled' : ''} aria-label="Incluir"></td>
        <td><b>${U.esc(r.nome || '—')}</b><span class="sub">${U.esc(U.fmtDoc(r.cnpj) || 'sem CNPJ')}${r.pedido_cliente ? ' · Ped. ' + U.esc(r.pedido_cliente) : ''}</span></td>
        <td>${U.date(r.data)}${r.tipo !== 'venda' ? `<span class="sub">${U.TIPOS_PEDIDO[r.tipo]}</span>` : ''}</td>
        <td>${r.itens.map((it) => `${U.num(it.caixas)} cx ${U.esc(nomeP(it.produto_id))} · ${U.money(it.valor_unitario)}/un${it.origem === 'último preço' ? ' <span class="muted">(último)</span>' : ''}`).join('<br>') || '—'}</td>
        <td>${U.esc(r.prazo || '—')}${r.prazoOrigem === 'último' ? ' <span class="muted">(último)</span>' : ''}<span class="sub">${U.esc(r.vendedor || '—')}${r.vendOrigem === 'último' ? ' (último)' : ''}</span></td>
        <td class="num"><b>${U.money(r.total)}</b></td>
        <td>${st}<span class="sub">${msgs}</span></td></tr>`;
    };
    const resumo = () => {
      const sel = rows.filter((r) => r.incluir && !r.erros.length);
      return `<span><b>${sel.length}</b> de ${rows.length} pedidos selecionados</span>` +
        prods.map((p) => `<span>${U.esc(p.nome)} <b>${U.num(sel.reduce((t, r) => t + r.itens.filter((i) => i.produto_id === p.id).reduce((a, i) => a + i.caixas, 0), 0))} cx</b></span>`).join('') +
        `<span>Total <b>${U.money(sel.reduce((t, r) => t + r.total, 0))}</b></span>` +
        `<span>Com erro <b>${rows.filter((r) => r.erros.length).length}</b></span>`;
    };
    let usarHoje = true;
    let usarObs = false;
    const v = await U.modal({
      title: `Conferir pedidos (${rows.length})`, wide: true,
      body: `<div class="summary" id="lote-resumo">${resumo()}</div>
        <label class="check" style="margin:2px 0 6px"><input type="checkbox" id="lote-obs"> Importar a coluna OBS como observação dos pedidos</label>
        <label class="check" style="margin:2px 0 10px"><input type="checkbox" id="lote-hoje" checked> Lançar todos com a data de hoje (${U.date(U.today())}) — desmarque para usar a data que veio em cada pedido</label>
        <p class="muted small">Preço, prazo e vendedor marcados com <i>(último)</i> vieram do histórico do cliente. Linhas com erro não são gravadas: corrija no texto e confira de novo.</p>
        <div class="table-wrap" style="max-height:58vh"><table class="t"><thead><tr><th></th><th>Cliente</th><th>Data</th><th>Itens</th><th>Prazo / vendedor</th><th class="num">Total</th><th>Situação</th></tr></thead>
        <tbody>${rows.map(linha).join('')}</tbody></table></div>`,
      buttons: [{ label: 'Voltar e corrigir', value: 'voltar' }, { label: 'Gravar pedidos', cls: 'btn-primary', value: 'ok' }],
      onOpen: (w) => {
        w.querySelector('#lote-hoje').onchange = (e) => { usarHoje = e.target.checked; };
        w.querySelector('#lote-obs').onchange = (e) => { usarObs = e.target.checked; };
        w.addEventListener('change', (e) => {
          const cb = e.target.closest('input[data-i]');
          if (!cb) return;
          rows[+cb.dataset.i].incluir = cb.checked;
          w.querySelector('#lote-resumo').innerHTML = resumo();
        });
      },
    });
    if (v === 'voltar') return Lote.abrir(texto);
    if (v !== 'ok') return;
    if (usarHoje) rows.forEach((r) => { r.data = U.today(); });
    if (!usarObs) rows.forEach((r) => { r.observacao = ''; });
    const n = Lote.gravar(rows);
    U.toast(n ? `${n} pedido(s) gravado(s)` : 'Nenhum pedido selecionado', n ? 'ok' : 'warn', 5000);
  };

  window.Lote = Lote;
})();
