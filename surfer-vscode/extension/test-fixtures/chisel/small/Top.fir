FIRRTL version 4.0.0
circuit Top :
  module Adder : @[src/Adder.scala 5:7]
    input clock : Clock @[src/Adder.scala 5:7]
    input reset : UInt<1> @[src/Adder.scala 5:7]
    input io : { a : UInt<8>, b : UInt<8> } @[src/Adder.scala 6:14]
    output out : UInt<8> @[src/Adder.scala 7:15]

    reg acc : UInt<8>, clock @[src/Adder.scala 9:16]
    node sum = add(io.a, io.b) @[src/Adder.scala 10:19]
    connect acc, tail(sum, 1) @[src/Adder.scala 11:7]
    connect out, acc @[src/Adder.scala 12:7]

  public module Top : @[src/Top.scala 3:7]
    input clock : Clock @[src/Top.scala 3:7]
    input reset : UInt<1> @[src/Top.scala 3:7]
    input in : { x : UInt<8>, y : UInt<8> }[2] @[src/Top.scala 4:14]
    output out : UInt<8> @[src/Top.scala 5:15]

    inst add0 of Adder @[src/Top.scala 7:20]
    connect add0.clock, clock
    connect add0.reset, reset
    connect add0.io.a, in[0].x @[src/Top.scala 8:13]
    connect add0.io.b, in[1].y @[src/Top.scala 9:13]
    wire w : UInt<8> @[src/Top.scala 10:15]
    connect w, add0.out @[src/Top.scala 11:5]
    connect out, w @[src/Top.scala 12:7]
