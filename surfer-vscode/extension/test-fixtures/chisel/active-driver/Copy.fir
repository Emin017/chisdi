FIRRTL version 4.0.0
circuit Copy :
  public module Copy : @[Copy.scala 3:7]
    input sel : UInt<1>
    input a : UInt<1>
    input b : UInt<1>
    output out : UInt<1>
    connect out, mux(sel, a, b) @[Copy.scala 8:10]
