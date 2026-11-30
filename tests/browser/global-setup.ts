import { useNativeCliStubs } from './native-cli-stubs.ts';
import {useSyntheticHarnessHomes} from '../../scripts/synthetic-harness-homes.ts';

// SHIP-16: POSIX workers inherit the same ready native CLIs. Windows workers use browser-server.ts.
export default function globalSetup() {
  const homes=useSyntheticHarnessHomes();
  const previousPath=process.env.PATH;
  const restorePath=()=>{if(previousPath===undefined)delete process.env.PATH;else process.env.PATH=previousPath;};
  try {
    const stubs=useNativeCliStubs();
    return ()=>{try{stubs();}finally{restorePath();homes();}};
  } catch(error) {restorePath();homes();throw error;}
}
