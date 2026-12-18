import { classifyMessage } from './classifier.js';

const samples = [
  {
    label: 'Ripley Portal Temuco (Armani/YSL)',
    text: `🛑 CUPO DISPONIBLE 🛑\n🕐Part time - Ripley Portal Temuco\n💄Por G. ARMANI- R. LAUREN- VALENTINO- YSL FRAG.- PRADA\n📆 Para este domingo 20\n$25.000 liquidos por día`,
  },
  {
    label: 'Ripley Portal Temuco (Cubierto)',
    text: `CUPO DISPONIBLE\nPart time - Ripley Portal Temuco\nPor G. ARMANI- R. LAUREN- VALENTINO- YSL FRAG.- PRADA\nPara este domingo 20\n$25.000 liquidos por día\nCubierto`,
  },
  {
    label: 'Paris Portal Temuco (Lancome)',
    text: `🛑 CUPO DISPONIBLE 🛑\n🕐Part time - Paris Portal Temuco\n💄Por LANCOME MAQ.- LANCOME TT.- LANCOME FRAG.\n📆 Para los días Sábado 26, domingo 27, lunes 28 y miércoles 30\n$25.000 liquidos por día\nDeben ser todos los días`,
  },
  {
    label: 'Falabella San Fernando',
    text: `🛑 CUPO DISPONIBLE\n🛑🕐Apoyo - Falabella San Fernando\n💄Por Giorgio Armani\n📆 Desde este sábado 19 hasta el jueves 24\n$30.000 liquidos por día`,
  },
  {
    label: 'Formación online Giorgio Armani',
    text: `Buen día! el día de hoy miércoles 16 ahora en unos minutos más 10:00 hrs se realizara formación de Giorgio Armani & Ralph Lauren de manera online tengo pocos cupos si alguien se quiere sumar me hablan y les mando el link`,
  },
  {
    label: 'Falabella Valdivia',
    text: `🛑 CUPO DISPONIBLE 🛑\n🕐 Part time -  Falabella Valdivia\n💄Por G. ARMANI- R. LAUREN- VALENTINO- YSL FRAG.- PRADA\n📆 Para este domingo 20, lunes 21 y domingo 27\n💲25.000 liquidos por día`,
  },
];

console.log('=== Simulación rápida con tus mensajes reales ===\n');
for (const s of samples) {
  const res = classifyMessage(s.text, { targetLocations: ['temuco'] });
  console.log(`${res.match ? '✅ RESPONDE' : '❌ IGNORA  '} | ${s.label}`);
  console.log(`             Motivo: ${res.reason}\n`);
}
