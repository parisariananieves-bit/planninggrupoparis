// ============================================================
// ACCESORIOS — TURNOS DE COLOCACIÓN (desde los mails de Ventas)
// ------------------------------------------------------------
// Administración de Ventas manda "VENTA DE ACCESORIOS <CLIENTE>" con un
// formulario fijo (CLIENTE / UNIDAD / VIN / ACCESORIO / COSTO / ...), con
// el Gmail de esta cuenta en copia. Postventa contesta "Responder a todos"
// proponiendo o confirmando el turno.
//
// Cada 15 min (trigger) se leen esos hilos y:
//   1) se arma/actualiza un pedido por hilo en la hoja "Accesorios — Turnos"
//   2) cada mail queda como evento en "Accesorios — Mails"
//   3) los eventos se vuelcan al Historial de la entrega del Planning
//      que tenga ese VIN (el mail trae los últimos 8 caracteres)
//
// Estados: SOLICITADO → PROPUESTO → CONFIRMADO → COLOCADO  (o CANCELADO)
//
// Instalación: pegar este archivo en el mismo proyecto de Apps Script
// del Planning y correr UNA vez accInstalarTrigger() a mano.
// ============================================================

var ACC_CFG = {
  ASUNTO: 'VENTA DE ACCESORIOS',
  DIAS_BUSQUEDA: 60,
  HOJA_TURNOS: 'Accesorios — Turnos',
  HOJA_MAILS: 'Accesorios — Mails',
  HORAS_SIN_RESPUESTA: 48,
  HORAS_SIN_CONFIRMAR: 24
};

var ACC_H_TUR = ['THREAD_ID','VIN','CLIENTE','NRO_CLIENTE','UNIDAD','ACCESORIO','COSTO','FORMA_PAGO',
  'ENTREGA_ESTIMADA','OBSERVACIONES','ESTADO','FECHA_ESTADO','FECHAS_PROPUESTAS','TURNO','ORIGEN_TURNO',
  'FECHA_SOLICITUD','SOLICITADO_POR','LINK'];
var ACC_H_EV = ['FECHA','VIN','CLIENTE','TIPO','DETALLE','REMITENTE','THREAD_ID','MSG_ID','LINK','PLANNING'];
var ACC_RANGO = {SOLICITADO:1, PROPUESTO:2, CONFIRMADO:3, COLOCADO:4};

// ------------------------------------------------------------
// SINCRONIZACIÓN (la corre el trigger)
// ------------------------------------------------------------
function accSincronizar(){
  var lock = LockService.getScriptLock();
  if(!lock.tryLock(25000)) return {ok:false, error:'Sincronización en curso, probá en un minuto.'};
  try{
    var shT = accHoja_(ACC_CFG.HOJA_TURNOS, ACC_H_TUR);
    var shE = accHoja_(ACC_CFG.HOJA_MAILS, ACC_H_EV);
    var porThread = {};
    accLeer_(shT).forEach(function(t){ porThread[String(t.THREAD_ID)] = t; });
    var vistos = {};
    accLeer_(shE).forEach(function(e){ vistos[String(e.MSG_ID)] = true; });
    var nuevosEv = [];

    var q = 'subject:"'+ACC_CFG.ASUNTO+'" newer_than:'+ACC_CFG.DIAS_BUSQUEDA+'d';
    GmailApp.search(q, 0, 100).forEach(function(hilo){
      var tid = hilo.getId();
      var msgs = hilo.getMessages();
      var link = hilo.getPermalink();

      // Datos del formulario: primer mensaje que lo tenga (propio o citado en una respuesta).
      var datos = null;
      for(var i=0;i<msgs.length && !datos;i++) datos = accParsearSolicitud_(msgs[i].getPlainBody());
      if(!datos || !datos.VIN) return;

      var t = porThread[tid];
      if(!t){
        t = {THREAD_ID:tid, ESTADO:'SOLICITADO', FECHA_ESTADO:msgs[0].getDate(), FECHA_SOLICITUD:msgs[0].getDate(),
             SOLICITADO_POR: accNombre_(msgs[0].getFrom()), FECHAS_PROPUESTAS:'', TURNO:'', ORIGEN_TURNO:''};
        porThread[tid] = t;
      }
      Object.keys(datos).forEach(function(k){ t[k] = datos[k]; });
      t.LINK = link;

      msgs.forEach(function(m){
        var id = m.getId();
        if(vistos[id]) return;
        var fecha = m.getDate();
        var propio = accSinCita_(m.getPlainBody());
        var remit = accNombre_(m.getFrom());
        var tipo, detalle;

        if(accParsearSolicitud_(propio)){
          tipo = 'SOLICITUD';
          detalle = [datos.ACCESORIO, datos.COSTO, datos.FORMA_PAGO].filter(String).join(' · ');
          if(fecha < t.FECHA_SOLICITUD){ t.FECHA_SOLICITUD = fecha; t.SOLICITADO_POR = remit; }
        } else {
          var slots = accExtraerFechas_(propio, fecha);
          var confirma = /\b(confirmad[oa]|confirmo|queda agendad[oa]|agendad[oa] para|turno asignado)\b/i.test(propio);
          if(/pedido a f[aá]brica|pedir a f[aá]brica/i.test(propio)) tipo = 'PEDIDO A FÁBRICA';
          else if(confirma && slots.length===1) tipo = 'TURNO CONFIRMADO';
          else if(slots.length) tipo = 'TURNO PROPUESTO';
          else tipo = 'RESPUESTA';
          detalle = accResumen_(propio);

          if(t.ORIGEN_TURNO !== 'manual'){
            if(tipo==='TURNO CONFIRMADO'){
              t.TURNO = slots[0]; t.ORIGEN_TURNO = 'mail'; t.FECHAS_PROPUESTAS = '';
              accSubirEstado_(t, 'CONFIRMADO', fecha);
            } else if(tipo==='TURNO PROPUESTO'){
              t.FECHAS_PROPUESTAS = slots.map(accFmt_).join(' | ');
              accSubirEstado_(t, 'PROPUESTO', fecha);
            }
          }
          if(tipo==='TURNO CONFIRMADO' || tipo==='TURNO PROPUESTO') detalle = slots.map(accFmtCorto_).join(' o ');
        }
        nuevosEv.push([fecha, datos.VIN, datos.CLIENTE, tipo, detalle, remit, tid, id, link, '']);
        vistos[id] = true;
      });
    });

    // Escritura en bloque
    var todos = Object.keys(porThread).map(function(k){ return porThread[k]; })
      .sort(function(a,b){ return (a._fila||1e9) - (b._fila||1e9); });
    if(todos.length){
      shT.getRange(2, 1, todos.length, ACC_H_TUR.length).setValues(todos.map(accFilaTurno_));
    }
    if(nuevosEv.length){
      nuevosEv.sort(function(a,b){ return a[0]-b[0]; });
      shE.getRange(shE.getLastRow()+1, 1, nuevosEv.length, ACC_H_EV.length).setValues(nuevosEv);
    }
    var volcados = accVolcarAlPlanning_();
    return {ok:true, pedidos:todos.length, mailsNuevos:nuevosEv.length, volcadosAlHistorial:volcados};
  } finally {
    lock.releaseLock();
  }
}

function accInstalarTrigger(){
  ScriptApp.getProjectTriggers().forEach(function(tr){
    if(tr.getHandlerFunction()==='accSincronizar') ScriptApp.deleteTrigger(tr);
  });
  ScriptApp.newTrigger('accSincronizar').timeBased().everyMinutes(15).create();
  return accSincronizar();
}

// ------------------------------------------------------------
// VOLCADO AL HISTORIAL DE LA ENTREGA
// Los eventos que todavía no tienen PLANNING se escriben en el historial
// de la entrega con ese VIN. Si la unidad todavía no está cargada en el
// Planning, quedan esperando y se vuelcan cuando aparezca.
// ------------------------------------------------------------
function accVolcarAlPlanning_(){
  var shE = accHoja_(ACC_CFG.HOJA_MAILS, ACC_H_EV);
  var eventos = accLeer_(shE).filter(function(e){ return !e.PLANNING; });
  if(!eventos.length) return 0;
  var idx = accIndicePlanning_();
  var porEntrega = {};   // "marca|id" → [eventos]
  eventos.forEach(function(e){
    var hit = accBuscarVin_(idx, e.VIN);
    if(!hit) return;
    var k = hit.marca+'|'+hit.id;
    (porEntrega[k] = porEntrega[k] || []).push(e);
  });
  var colPlanning = ACC_H_EV.indexOf('PLANNING') + 1;
  var colHist = accColCampo_('historial');
  var n = 0;
  Object.keys(porEntrega).forEach(function(k){
    var p = k.split('|'), marca = p[0], id = p.slice(1).join('|');
    var rowIdx = findRowIndexById_(marca, id);
    if(rowIdx === -1) return;
    var sheet = getSheetPorMarca_(marca);
    var celda = sheet.getRange(rowIdx, colHist);
    var arr = []; try{ arr = celda.getValue() ? JSON.parse(celda.getValue()) : []; }catch(err){ arr = []; }
    porEntrega[k].forEach(function(e){
      arr.push({fecha: Utilities.formatDate(new Date(e.FECHA), Session.getScriptTimeZone(), 'dd/MM/yyyy HH:mm'), texto: accTextoHistorial_(e)});
      shE.getRange(e._fila, colPlanning).setValue(k);
      n++;
    });
    celda.setValue(JSON.stringify(arr));
  });
  return n;
}

function accTextoHistorial_(e){
  var quien = e.REMITENTE ? ' ('+e.REMITENTE+')' : '';
  var det = e.DETALLE ? ': '+e.DETALLE : '';
  switch(String(e.TIPO)){
    case 'SOLICITUD':        return '🧩 Pedido de accesorio enviado por mail'+quien+det;
    case 'TURNO PROPUESTO':  return '📅 Postventa propuso turno para accesorios'+quien+det;
    case 'TURNO CONFIRMADO': return '✅ Turno de colocación de accesorios confirmado'+quien+det;
    case 'PEDIDO A FÁBRICA': return '🏭 Accesorio pedido a fábrica'+quien+det;
    case 'COLOCADO':         return '🔧 Accesorio colocado'+quien+det;
    case 'CANCELADO':        return '⛔ Pedido de accesorio cancelado'+quien+det;
    default:                 return '✉️ Novedad en el mail de accesorios'+quien+det;
  }
}

// ------------------------------------------------------------
// API — la usa la vista Logística → Accesorios y el detalle de la entrega
// ------------------------------------------------------------
function accListar_(){
  var idx = accIndicePlanning_();
  var hoy = new Date();
  var turnos = accLeer_(accHoja_(ACC_CFG.HOJA_TURNOS, ACC_H_TUR)).map(function(t){
    var hit = accBuscarVin_(idx, t.VIN);
    var o = accLimpio_(t);
    o.ENTREGA = hit ? {marca:hit.marca, id:hit.id, fecha:hit.fecha, hora:hit.hora, sucursal:hit.sucursal,
                       cliente:hit.cliente, modelo:hit.modelo, chasis:hit.chasisOriginal, entregada:hit.entregada} : null;
    o.ALERTAS = accAlertas_(t, hit, hoy);
    return o;
  });
  return {ok:true, turnos:turnos, actualizado:new Date().toISOString()};
}

/** Carga manual del turno confirmado. fecha = 'yyyy-MM-ddTHH:mm' (input datetime-local) o 'dd/MM/yyyy HH:mm'. */
function accConfirmarTurno_(threadId, fecha, usuario){
  var f = accParseFecha_(fecha);
  if(!f) return {ok:false, error:'Fecha inválida'};
  return accActualizar_(threadId, usuario, function(t){
    t.TURNO = f; t.ORIGEN_TURNO = 'manual'; t.ESTADO = 'CONFIRMADO'; t.FECHA_ESTADO = new Date(); t.FECHAS_PROPUESTAS = '';
    return ['TURNO CONFIRMADO', accFmtCorto_(f)];
  });
}

function accCambiarEstado_(threadId, estado, usuario, nota){
  var e = String(estado||'').toUpperCase();
  if(['COLOCADO','CANCELADO','SOLICITADO'].indexOf(e)===-1) return {ok:false, error:'Estado inválido'};
  return accActualizar_(threadId, usuario, function(t){
    t.ESTADO = e; t.FECHA_ESTADO = new Date(); t.ORIGEN_TURNO = 'manual';
    if(e==='SOLICITADO'){ t.TURNO = ''; t.FECHAS_PROPUESTAS = ''; }
    return [e==='SOLICITADO' ? 'RESPUESTA' : e, nota || (e==='SOLICITADO' ? 'Turno anulado, vuelve a coordinarse' : '')];
  });
}

function accActualizar_(threadId, usuario, fn){
  var lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try{
    var shT = accHoja_(ACC_CFG.HOJA_TURNOS, ACC_H_TUR);
    var t = accLeer_(shT).filter(function(x){ return String(x.THREAD_ID)===String(threadId); })[0];
    if(!t) return {ok:false, error:'No se encontró el pedido'};
    var r = fn(t);
    shT.getRange(t._fila, 1, 1, ACC_H_TUR.length).setValues([accFilaTurno_(t)]);
    accHoja_(ACC_CFG.HOJA_MAILS, ACC_H_EV).appendRow([new Date(), t.VIN, t.CLIENTE, r[0], r[1]||'',
      usuario || 'Planning', t.THREAD_ID, 'manual-'+Date.now(), t.LINK, '']);
    accVolcarAlPlanning_();
    return {ok:true, turno:accLimpio_(t)};
  } finally {
    lock.releaseLock();
  }
}

// ------------------------------------------------------------
// ALERTAS
// ------------------------------------------------------------
function accAlertas_(t, hit, hoy){
  var a = [];
  if(t.ESTADO==='CANCELADO' || t.ESTADO==='COLOCADO') return a;
  var horas = function(d){ return d instanceof Date ? (hoy - d)/36e5 : 0; };
  if(!hit) a.push({nivel:'media', texto:'VIN no encontrado en el Planning'});
  if(t.ESTADO==='SOLICITADO' && horas(t.FECHA_SOLICITUD) > ACC_CFG.HORAS_SIN_RESPUESTA)
    a.push({nivel:'alta', texto:'Sin respuesta de Postventa hace más de '+ACC_CFG.HORAS_SIN_RESPUESTA+' h'});
  if(t.ESTADO==='PROPUESTO' && horas(t.FECHA_ESTADO) > ACC_CFG.HORAS_SIN_CONFIRMAR)
    a.push({nivel:'media', texto:'Turno propuesto sin confirmar'});
  if(t.ESTADO==='CONFIRMADO' && t.TURNO instanceof Date && t.TURNO < hoy)
    a.push({nivel:'media', texto:'Turno vencido: marcar como colocado'});
  if(t.TURNO instanceof Date && hit && !hit.entregada && hit.fechaDate && t.TURNO > hit.fechaDate)
    a.push({nivel:'alta', texto:'El turno es posterior a la fecha de entrega ('+hit.fecha+')'});
  return a;
}

// ------------------------------------------------------------
// ÍNDICE DEL PLANNING (VIN → entrega), liviano: solo las columnas necesarias
// ------------------------------------------------------------
function accIndicePlanning_(){
  var cols = {};
  ['id','fecha','hora','sucursal','cliente','modelo','chasis','entregada'].forEach(function(k){ cols[k] = accColCampo_(k) - 1; });
  var out = [];
  Object.keys(HOJAS).forEach(function(marca){
    var sh = getSheetPorMarca_(marca);
    if(!sh || sh.getLastRow() < 2) return;
    var ancho = Math.min(sh.getLastColumn(), CAMPOS.length);
    sh.getRange(2, 1, sh.getLastRow()-1, ancho).getValues().forEach(function(r){
      if(!r[cols.id]) return;
      var vin = accNormVin_(r[cols.chasis]);
      if(!vin) return;
      var fecha = formatFecha_(r[cols.fecha]), hora = formatHora_(r[cols.hora]);
      out.push({marca:marca, id:String(r[cols.id]), vin:vin, chasisOriginal:String(r[cols.chasis]),
        fecha:fecha, hora:hora, fechaDate:accFechaEntrega_(fecha, hora), sucursal:r[cols.sucursal],
        cliente:String(r[cols.cliente]||''), modelo:String(r[cols.modelo]||''),
        entregada: r[cols.entregada]===true || String(r[cols.entregada]).toUpperCase()==='TRUE'});
    });
  });
  return out;
}

/** Coincidencia por final del VIN. Si el mismo VIN está en varias entregas, toma la de fecha más nueva;
    si el final coincide con VINs distintos, no une (ambiguo). */
function accBuscarVin_(idx, vinMail){
  var n = accNormVin_(vinMail);
  if(n.length < 6) return null;
  var hits = idx.filter(function(x){ return x.vin.slice(-n.length)===n || n.slice(-x.vin.length)===x.vin; });
  if(!hits.length) return null;
  var distintos = {}; hits.forEach(function(h){ distintos[h.vin] = true; });
  if(Object.keys(distintos).length > 1) return null;
  hits.sort(function(a,b){ return (b.fechaDate||0) - (a.fechaDate||0); });
  return hits[0];
}

function accColCampo_(k){
  for(var i=0;i<CAMPOS.length;i++){ if(CAMPOS[i].k===k) return i+1; }
  throw new Error('Campo '+k+' no existe en CAMPOS');
}

function accFechaEntrega_(fecha, hora){
  var m = String(fecha||'').match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if(!m) return null;
  var h = String(hora||'').match(/(\d{1,2}):(\d{2})/);
  return new Date(+m[3], +m[2]-1, +m[1], h ? +h[1] : 23, h ? +h[2] : 59);
}

// ------------------------------------------------------------
// PARSEO DE MAILS
// ------------------------------------------------------------
function accParsearSolicitud_(txt){
  txt = String(txt||'');
  if(!/^\s*VIN\s*:/im.test(txt) || !/^\s*ACCESORIOS?\s*:/im.test(txt)) return null;
  var c = function(et){ var m = txt.match(new RegExp('^\\s*'+et+'\\s*:[ \\t]*(.*)$', 'im')); return m ? m[1].trim() : ''; };
  var cli = c('CLIENTE');
  var nro = cli.match(/\((\d+)\)/);
  return {
    VIN: accNormVin_(c('VIN')),
    CLIENTE: cli.replace(/\(\d+\)/, '').replace(/\s+/g, ' ').trim(),
    NRO_CLIENTE: nro ? nro[1] : '',
    UNIDAD: c('UNIDAD'),
    ACCESORIO: c('ACCESORIOS?'),
    COSTO: c('COSTO'),
    FORMA_PAGO: c('FORMA DE PAGO'),
    ENTREGA_ESTIMADA: c('FECHA ESTIMADA DE ENTREGA'),
    OBSERVACIONES: c('OBSERVACIONES')
  };
}

/** Deja solo el texto propio del mensaje (corta la cadena citada de Outlook / Gmail). */
function accSinCita_(body){
  body = String(body||'');
  var cortes = [
    /[\r\n][ \t]*De:[^\r\n]*[\r\n]+[ \t]*Enviado( el)?:/i,
    /[\r\n][ \t]*From:[^\r\n]*[\r\n]+[ \t]*Sent:/i,
    /[\r\n]-{2,}\s*(Mensaje original|Original Message|Forwarded message)/i,
    /[\r\n]El [^\r\n]+escribi[oó]:/i,
    /[\r\n]On [^\r\n]+wrote:/i
  ];
  var fin = body.length;
  cortes.forEach(function(re){ var i = body.search(re); if(i >= 0 && i < fin) fin = i; });
  return body.slice(0, fin).trim();
}

var ACC_DIAS_ = {domingo:0, lunes:1, martes:2, miercoles:3, jueves:4, viernes:5, sabado:6};

/** Horarios propuestos en texto libre: "miércoles 16:00hs", "jueves 16 hs", "17/12 10:30". */
function accExtraerFechas_(txt, base){
  var t = String(txt||'').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
  var out = [], m;
  var reDia = /\b(lunes|martes|miercoles|jueves|viernes|sabado)\b[^\d\n]{0,25}?(\d{1,2})(?:[:.](\d{2})\s*(?:hs|h)?|\s*(?:hs|h)\b)/g;
  while((m = reDia.exec(t))){
    if(+m[2] > 23) continue;
    var d = new Date(base); d.setHours(0,0,0,0);
    var diff = (ACC_DIAS_[m[1]] - d.getDay() + 7) % 7;
    if(diff===0) diff = 7;
    d.setDate(d.getDate()+diff);
    d.setHours(+m[2], m[3] ? +m[3] : 0, 0, 0);
    out.push(d);
  }
  var reFecha = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?(?:[^\d\n]{0,12}?(\d{1,2})(?:[:.](\d{2}))?\s*(?:hs|h)?)?/g;
  while((m = reFecha.exec(t))){
    var dia = +m[1], mes = +m[2];
    if(mes<1 || mes>12 || dia<1 || dia>31) continue;
    var y = m[3] ? +m[3] : base.getFullYear(); if(y < 100) y += 2000;
    var hh = (m[4] && +m[4] <= 23) ? +m[4] : 0;
    var f = new Date(y, mes-1, dia, hh, m[5] ? +m[5] : 0);
    if(!m[3] && f < new Date(base.getFullYear(), base.getMonth(), base.getDate())) f.setFullYear(y+1);
    out.push(f);
  }
  var unicos = {};
  out.forEach(function(x){ if(!isNaN(x)) unicos[x.getTime()] = x; });
  return Object.keys(unicos).map(function(k){ return unicos[k]; }).sort(function(a,b){ return a-b; });
}

/** Primeras líneas del mensaje, sin firma. */
function accResumen_(txt){
  var lineas = [];
  var partes = String(txt||'').split(/\r?\n/);
  for(var i=0;i<partes.length;i++){
    var s = partes[i].trim();
    if(!s) continue;
    if(/@|^(tel|mobil|m[oó]vil|cel)\b|^paris grupo|^grupo paris|^av\./i.test(s)) break;
    lineas.push(s.replace(/\.{2,}$/, ''));
    if(lineas.length >= 5) break;
  }
  return lineas.join(' · ').slice(0, 250);
}

// ------------------------------------------------------------
// HELPERS
// ------------------------------------------------------------
function accHoja_(nombre, headers){
  var ss = getSS_();
  var sh = ss.getSheetByName(nombre);
  if(!sh){
    sh = ss.insertSheet(nombre);
    sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

function accLeer_(sh){
  if(sh.getLastRow() < 2) return [];
  var v = sh.getDataRange().getValues();
  var h = v.shift();
  return v.map(function(r, i){ var o = {_fila:i+2}; h.forEach(function(k, j){ o[k] = r[j]; }); return o; });
}

function accFilaTurno_(t){
  return ACC_H_TUR.map(function(k){ return (t[k]===undefined || t[k]===null) ? '' : t[k]; });
}

function accNormVin_(v){ return String(v||'').toUpperCase().replace(/[^A-Z0-9]/g, ''); }

function accNombre_(from){
  var m = String(from||'').match(/^\s*"?([^"<]+?)"?\s*</);
  return m ? m[1].trim() : String(from||'');
}

function accSubirEstado_(t, estado, fecha){
  if(t.ESTADO==='CANCELADO') return;
  if((ACC_RANGO[estado]||0) >= (ACC_RANGO[t.ESTADO]||0)){ t.ESTADO = estado; t.FECHA_ESTADO = fecha; }
}

function accFmt_(d){
  var p = function(n){ return String(n).padStart(2,'0'); };
  return p(d.getDate())+'/'+p(d.getMonth()+1)+'/'+d.getFullYear()+' '+p(d.getHours())+':'+p(d.getMinutes());
}
function accFmtCorto_(d){
  var dias = ['dom','lun','mar','mié','jue','vie','sáb'];
  var p = function(n){ return String(n).padStart(2,'0'); };
  return dias[d.getDay()]+' '+p(d.getDate())+'/'+p(d.getMonth()+1)+' '+p(d.getHours())+':'+p(d.getMinutes());
}

function accParseFecha_(s){
  s = String(s||'').trim();
  var iso = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
  if(iso) return new Date(+iso[1], +iso[2]-1, +iso[3], +iso[4], +iso[5]);
  var m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2}))?/);
  return m ? new Date(+m[3], +m[2]-1, +m[1], m[4] ? +m[4] : 0, m[5] ? +m[5] : 0) : null;
}

function accLimpio_(o){
  var r = {};
  Object.keys(o).forEach(function(k){ if(k.charAt(0)!=='_') r[k] = (o[k] instanceof Date) ? o[k].toISOString() : o[k]; });
  return r;
}
