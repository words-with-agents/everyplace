<script setup lang="ts">
defineProps<{ index: number }>()
</script>

<template>
  <svg aria-hidden="true" viewBox="0 0 160 122" fill="none" stroke="#293846" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
    <g stroke="none">
      <circle cx="81" cy="58" r="52" fill="#ffe1ab" />
      <path d="M6 97 38 55 58 76 96 37 148 97" fill="#98b9c9" />
      <path d="M42 97 111 42 150 97" fill="#6d91ad" />
      <path d="M14 101Q51 78 87 90T146 101Q75 120 14 101" fill="#df9c50" />
      <path d="M10 98 18 82H14L21 66 28 82H25L32 98M131 96 138 80H135L142 62 149 80H146L153 96" fill="#326667" />
    </g>
    <g v-if="index === 0">
      <g transform="rotate(-12 68 64)">
        <rect x="39" y="26" width="56" height="73" rx="5" fill="#f2a953" />
        <path d="M50 41h30M50 50h20M50 59h18M50 68h16" />
      </g>
      <g transform="rotate(10 96 62)">
        <path d="M69 26h40l15 15v55H69z" fill="#fff9e9" />
        <path d="M109 26v15h15" fill="#f8c575" />
        <path d="m88 52-8 7 8 7m17-14 8 7-8 7m-6-18-6 22M81 82h28" />
      </g>
    </g>
    <g v-else-if="index === 1">
      <path d="M88 72h17l6 19H82z" fill="#b9cbd4" />
      <rect x="51" y="27" width="87" height="56" rx="5" fill="#fff9e9" />
      <rect x="57" y="33" width="75" height="39" rx="2" fill="#52869a" />
      <rect x="25" y="55" width="61" height="39" rx="4" fill="#fff9e9" />
      <path d="M17 94h77l-6 7H23z" fill="#eab164" />
      <path d="m45 74 7 7 14-14" stroke="#27685b" stroke-width="4" />
      <circle cx="106" cy="52" r="15" fill="#ffc16b" />
      <path d="M106 42v10l6 4" />
    </g>
    <g v-else-if="index === 2">
      <path d="M9 99C45 99 16 67 42 67M117 66C149 66 114 99 154 99" stroke-width="6" />
      <path d="M39 54h23v26H39q-11-13 0-26Z" fill="#ffb053" />
      <path d="M97 51h20q15 15 0 30H97z" fill="#fff9e9" />
      <path d="M62 61h12m-12 12h12m-20-19v26m51-29v30M80 34v10m-16-5 5 7m26-7-5 7" stroke-width="3" />
    </g>
    <g v-else>
      <path d="M38 22h76q5 0 5 5v38q0 5-5 5H72L55 83V70H38q-5 0-5-5V27q0-5 5-5Z" fill="#fff9e9" />
      <path d="M46 35h53M46 45h32M46 55h21" />
      <path d="M115 73q16 0 21 24l-39 6V85Z" fill="#4a8394" />
      <circle cx="116" cy="65" r="11" fill="#ffd49d" />
      <path d="M30 98q1-23 21-23t23 26Z" fill="#ffad4f" />
      <circle cx="51" cy="67" r="11" fill="#ffd49d" />
      <path d="M39 68q-1-18 17-13l9 8-11-1-7 9zM104 67q-2-18 15-14 13 3 6 19l-7-7-5-6Z" fill="#293846" />
      <path d="m66 76 16 4 14-6v26l-15 6-15-5z" fill="#fff9e9" />
      <path d="m82 80-1 26" />
    </g>
  </svg>
</template>
