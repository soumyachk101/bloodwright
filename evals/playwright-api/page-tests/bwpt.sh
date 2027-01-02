cd ~/work/pt; export PT_BW=1 PT_OFF=${OFF:-100} PT_OUT=$HOME/work/pt/bw.ndjson PT_ASSETS=$HOME/work/pw/tests/assets; touch $PT_OUT; mkdir -p bwlog
for p in ${FILES:-outbw/*.spec.mjs}; do export PT_FILE=$(basename $p .spec.mjs); for i in $(seq 1 25); do b=$(wc -l < $PT_OUT)
 timeout 240 node ~/repos/bloodwright/packages/bloodwright/cli.js test -c bw.config.mjs --executable-path ~/.local/bin/google-chrome $p > bwlog/$PT_FILE.$i.log 2>&1; rc=$?
 [ $b = $(wc -l < $PT_OUT) ] && break; grep -q " passed, .* skipped" bwlog/$PT_FILE.$i.log && break; done; echo "$PT_FILE $i rc=$rc $(grep -c . $PT_OUT)"; done; echo DONE
